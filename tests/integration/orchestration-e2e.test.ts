import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createOpcServer,
  createProductionServerDepsFromEnv,
  getOpcServerBackgroundRuntime,
} from '../../apps/server/src/index.js';
import { deriveDefaultCoordinatorPrincipalId } from '../../apps/server/src/founder-desk-routes.js';
import { OpcServerBackgroundRuntime } from '../../apps/server/src/background-runtime.js';
import {
  DeterministicEmbeddingProvider,
  HttpModelGateway,
  LocalArtifactStore,
  MAGPIE_CODEX_MODELS,
  ManagedMcpGateway,
  buildPricingMapFromCatalog,
  type McpGatewayPort,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
  type SandboxRunnerPort,
} from '../../packages/gateway/src/index.js';
import {
  promoteMemory,
  proposeMemory,
  publishCapability,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  recordExecutionExperience,
  registerCapabilityVersion,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import {
  CommandBus,
  answerClarificationRequest,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  grantPermission,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  reconcileFact,
  recordHandedOffAttemptUnknown,
  registerArtifact,
  replanTask,
  runMigrations,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  wakeDueWaits,
  withIsolatedTestDb,
  type T0ToolValidatorRegistry,
} from '../../packages/kernel/src/index.js';
import {
  activateManifest,
  compileManifest,
  createOrganization,
  evaluateManifest,
  proposeBlueprint,
  reviewBlueprint,
  revokeManifest,
  startManifestTrial,
} from '../../packages/org/src/index.js';
import {
  LoopDetector,
  type ExecutionProfileCandidate,
  type ExternalActionAdapterPort,
} from '../../packages/runtime/src/index.js';
import { OpcError, microUsd, nonNegativeMicroUsd } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DOC_A_TEXT = [
  '# 方案 A：自建云服务器 + Docker',
  '月度成本：约 ¥320/月（2核4G + 50GB SSD），流量按量计费。',
  '运维复杂度：高，需要自行维护 Nginx 反向代理、SSL 证书续期、数据库备份与安全补丁。',
  '冷启动与扩容弹性：常驻进程无冷启动延迟，但突发流量需手动扩容节点。',
].join('\n');

const DOC_B_TEXT = [
  '# 方案 B：托管云平台 Serverless',
  '月度成本：基础档约 ¥180/月，超出免费额度后按请求次数和构建时长计费。',
  '运维复杂度：低，自动 HTTPS、自动部署、零基础架构日常巡检。',
  '冷启动与扩容弹性：自动秒级横向扩容，但空闲函数存在 200ms–800ms 冷启动延迟。',
].join('\n');

function makeSseResponse(
  chunks: readonly string[],
  usage: { prompt_tokens: number; completion_tokens: number } = {
    prompt_tokens: 240,
    completion_tokens: 160,
  },
): Response {
  const encoder = new TextEncoder();
  const lines: string[] = chunks.map(
    (delta) => `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`,
  );
  lines.push(
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage,
    })}\n\n`,
  );
  lines.push('data: [DONE]\n\n');
  const payload = lines.join('');
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

async function startLoopbackSseServer(
  respond: (callIndex: number, bodyText: string) => string,
): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  let callIndex = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      callIndex += 1;
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const content = respond(callIndex, rawBody);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-orch-${callIndex}`,
          choices: [{ delta: { content } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-orch-${callIndex}`,
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resClose, rejClose) =>
        server.close((err) => (err ? rejClose(err) : resClose())),
      );
    },
  };
}

describe('End-to-End User Interaction & Agent Orchestration (All 9 Acceptance Scenarios)', () => {
  let tempRoot = '';

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'opc-orch-e2e-'));
  });

  afterAll(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('Flagship Scenario (1, 2, 4, 8, 9): Q&A creates zero tasks -> uploads 2 text materials -> T0 text.analyze_sources auto-verifies -> HR agent + ACL Memory/RAG generates sourced comparison report -> mid-delivery replan v2 appends new dimension reusing Step 1 -> COMPLETED', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      // Prove migration 0010 idempotency & zero RLS
      const sql0010 = await readFile(
        join(REPO_MIGRATIONS_DIR, '0010_orchestration_clarification_replan.sql'),
        'utf8',
      );
      expect(sql0010).not.toMatch(/ROW\s+LEVEL\s+SECURITY/i);
      await pool.query(sql0010);
      expect((await runMigrations(pool, REPO_MIGRATIONS_DIR)).applied).toEqual([]);

      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `flagship-${randomUUID()}`));
      const embeddingProvider = new DeterministicEmbeddingProvider();

      const co = await bootstrapCompany(pool, {
        companyName: 'Flagship Research Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-flagship:${randomUUID()}`,
      });
      const coOther = await bootstrapCompany(pool, {
        companyName: 'External Rival Co',
        founderName: 'Rival CEO',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 4, maxRequests: 4, maxQueued: 8, maxWaitMs: 10_000 },
        idempotencyKey: `boot-rival:${randomUUID()}`,
      });

      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `svc-worker:${randomUUID()}`,
        kind: 'service',
        name: 'System Coordinator & T0 Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.verify',
          'view.query',
          'memory.read',
          'agent.lifecycle.manage',
          'capability.publish',
        ],
        issueApiToken: true,
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `human-colleague:${randomUUID()}`,
        kind: 'human',
        name: 'Colleague Private',
        permissions: [
          'view.query',
          'memory.propose',
          'org.request.route',
          'agent.lifecycle.manage',
          'step.claim',
          'step.result.submit',
        ],
        issueApiToken: true,
      });

      // Create an active org & compile+activate an HR Agent (role_ref: 'analyst.comparison')
      const researchOrg = await createOrganization(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `org-research:${randomUUID()}`,
        parentOrgId: co.rootOrgId,
        name: '调研分析部',
        mandate: '负责技术方案对比、证据核验与调研报告编写',
      });
      const bp = await proposeBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `bp:${randomUUID()}`,
        blueprintKey: 'analyst-comparison-bp',
        homeOrgId: researchOrg.result.id,
        roleRef: 'analyst.comparison',
        missionRef: '撰写带严格来源引用的多方案对比分析报告',
        gapRationale: '需要具备来源核验能力的专职对比分析角色',
        costComparison: '比人工调研节省 70% 耗时',
        requestedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        allowedOperations: ['text.analyze_sources', 'materials.list_and_read', 'report.compare'],
        touchedDomains: ['research'],
      });
      await reviewBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `bp-rev:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: bp.result.stateVersion,
      });
      const manifest = await compileManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        authorizedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        trialBudgetCapMicroUsd: microUsd(5_000_000n),
      });
      const evaluated = await evaluateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `man-eval:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: manifest.result.stateVersion,
        rubricRef: 'eval:analyst-comparison-pass',
      });
      const trialEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-trial:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Trial & Operating Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      const trial = await startManifestTrial(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-trial:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        agentName: '调研对比专家 Agent',
        parentEnvelopeId: trialEnv.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(5_000_000n),
      });
      const trialManifestVersion = (
        await pool.query<{ state_version: number }>(
          'SELECT state_version FROM opc.agent_manifest_version WHERE id = $1',
          [manifest.result.manifestId],
        )
      ).rows[0]!.state_version;
      const activated = await activateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `man-act:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        expectedStateVersion: Number(trialManifestVersion),
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      const hrAgentPrincipalId =
        activated.result.activatedAgentPrincipalIds[0] ?? trial.result.agentPrincipalId;

      // Seed 1 authorized company:shared memory + 1 private unauthorized memory (owned by Colleague Private) + 1 cross-tenant memory!
      const sharedMem = await proposeMemory(bus, embeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `mem-shared:${randomUUID()}`,
        scopeRef: 'company:shared',
        factKey: 'deploy.budget.ceiling',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: '2026 部署方案内部预算基线',
        contentText: '公司2026年部署方案内部基线：月度基础设施预算红线为 ¥500/月，优先选择低运维方案。',
        sourceRef: 'policy://infra-budget-2026',
        purpose: 'general',
        rightsRef: 'internal',
      });
      const sharedMemVerified = await verifyMemory(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `mem-shared-v:${randomUUID()}`,
        memoryId: sharedMem.result.memory.memoryId,
        version: sharedMem.result.memory.version,
        verdict: 'PASS',
        evidenceRefs: ['verify:budget-doc'],
      });
      await promoteMemory(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `mem-shared-p:${randomUUID()}`,
        memoryId: sharedMem.result.memory.memoryId,
        expectedVersion: sharedMemVerified.result.memory.version,
      });

      const privateMem = await proposeMemory(bus, embeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `mem-priv:${randomUUID()}`,
        scopeRef: 'private:colleague-only',
        factKey: 'secret.colleague.salary',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: '同事私有部署备忘',
        contentText: 'TOP_SECRET_PRIVATE_NOTE_DO_NOT_LEAK_部署方案私有备忘录',
        sourceRef: 'private://colleague-diary',
        purpose: 'private',
        rightsRef: 'restricted',
      });
      const privateMemVerified = await verifyMemory(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `mem-priv-v:${randomUUID()}`,
        memoryId: privateMem.result.memory.memoryId,
        version: privateMem.result.memory.version,
        verdict: 'PASS',
        evidenceRefs: ['verify:priv'],
      });
      await promoteMemory(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `mem-priv-p:${randomUUID()}`,
        memoryId: privateMem.result.memory.memoryId,
        expectedVersion: privateMemVerified.result.memory.version,
      });

      // Rival company memory must also never leak
      await proposeMemory(bus, embeddingProvider, {
        companyId: coOther.companyId,
        actorPrincipalId: coOther.founderPrincipalId,
        idempotencyKey: `mem-rival:${randomUUID()}`,
        scopeRef: 'company:shared',
        factKey: 'rival.deploy.secret',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: '跨租户隔离测试记忆',
        contentText: 'CROSS_TENANT_SECRET_DO_NOT_LEAK_部署方案',
        sourceRef: 'rival://secret',
        purpose: 'general',
        rightsRef: 'internal',
      });

      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      let deskCallCount = 0;
      const workerPromptLogs: string[] = [];

      const modelGateway = new HttpModelGateway({
        baseUrl: 'http://mock-magpie.local/v1',
        apiKey: 'mock-key',
        defaultModel: 'codex/gpt-6.2-sol',
        models: MAGPIE_CODEX_MODELS,
        pricingByModel: buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS),
        fetchFn: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages: Array<{ role: string; content: unknown }>;
          };
          const joined = body.messages
            .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
            .join('\n');

          // Detect Worker AgentHarness calls vs Founder Desk Coordinator calls
          if (joined.includes('{"type":"complete"') || joined.includes('[EXECUTOR_ROLE_AND_BOUNDARIES]')) {
            workerPromptLogs.push(joined);
            const isV2 = joined.includes('冷启动与扩容弹性');
            const outputText = isV2
              ? [
                  '## 部署方案三维对比报告（方案 v2）',
                  '',
                  '| 维度 | 方案 A（自建云+Docker） | 方案 B（Serverless） | 来源 |',
                  '|---|---|---|---|',
                  '| 成本 | 约 ¥320/月，低于公司 ¥500/月基线 | 基础约 ¥180/月，超额按量 | [来源: option-a.md #L2]、[来源: option-b.md #L2]、[来源: policy://infra-budget-2026] |',
                  '| 运维复杂度 | 高（需自行维护 Nginx/SSL/备份） | 低（自动 HTTPS/部署） | [来源: option-a.md #L3]、[来源: option-b.md #L3] |',
                  '| 冷启动与扩容弹性 | 无冷启动但需手动扩容 | 自动秒级扩容，存在 200-800ms 冷启动 | [来源: option-a.md #L4]、[来源: option-b.md #L4] |',
                  '',
                  '### 结论建议',
                  '结合公司预算红线（¥500/月）与低运维偏好，优先推荐方案 B，若对冷启动极其敏感可选方案 A。',
                ].join('\n')
              : [
                  '## 部署方案二维对比报告（方案 v1）',
                  '',
                  '| 维度 | 方案 A（自建云+Docker） | 方案 B（Serverless） | 来源 |',
                  '|---|---|---|---|',
                  '| 成本 | 约 ¥320/月，低于公司 ¥500/月基线 | 基础约 ¥180/月，超额按量 | [来源: option-a.md #L2]、[来源: option-b.md #L2]、[来源: policy://infra-budget-2026] |',
                  '| 运维复杂度 | 高（需自行维护 Nginx/SSL/备份） | 低（自动 HTTPS/部署） | [来源: option-a.md #L3]、[来源: option-b.md #L3] |',
                ].join('\n');
            return makeSseResponse([
              JSON.stringify({
                type: 'complete',
                summary: isV2
                  ? '已完成包含「成本、运维复杂度、冷启动与扩容弹性」三个维度的带来源对比报告。'
                  : '已完成包含「成本、运维复杂度」两个维度的带来源对比报告。',
                outputText,
              }),
            ]);
          }

          deskCallCount += 1;
          // Desk Call 1: Pure Q&A -> mode: 'qa', MUST NOT create task
          if (deskCallCount === 1) {
            return makeSseResponse([
              JSON.stringify({
                mode: 'qa',
                reply: 'Serverless 适合波动流量与低运维团队，自建容器适合稳定长驻负载。',
              }),
            ]);
          }
          // Desk Call 2: Proposal for Flagship 2-step comparison report (T0 text.analyze_sources -> T2 HR analyst synthesis)
          if (deskCallCount === 2) {
            expect(joined).toContain('[LIVE_AVAILABLE_CAPABILITIES]');
            expect(joined).toContain('text.analyze_sources');
            expect(joined).toContain('analyst.comparison');
            return makeSseResponse([
              JSON.stringify({
                mode: 'proposal',
                reply: '已收到两份方案材料，建议先用确定性文本分析工具提取来源证据，再由调研分析角色输出对比报告。',
                taskProposal: {
                  title: '部署方案来源对比报告',
                  goal: '对比两份部署方案材料的成本与运维复杂度，输出带来源引用的对比报告',
                  acceptanceCriteria: [
                    '结论必须带有明确来源引用',
                    '覆盖成本与运维复杂度两个对比维度',
                  ],
                  orgName: '调研分析部',
                  intensity: 'standard',
                  steps: [
                    {
                      title: '提取两份材料的成本与运维证据',
                      executionMode: 'deterministic_tool',
                      capabilityRef: 'text.analyze_sources',
                      dimensions: ['成本', '运维复杂度'],
                      acceptanceCriteria: ['提取带行号的原文来源证据'],
                    },
                    {
                      title: '撰写带来源的二维对比报告',
                      intensity: 'standard',
                      dependsOnStepIndexes: [0],
                      requiredRoleRef: 'analyst.comparison',
                      dimensions: ['成本', '运维复杂度'],
                      acceptanceCriteria: ['报告包含明确来源引用并覆盖成本与运维复杂度'],
                    },
                  ],
                },
              }),
            ]);
          }
          // Desk Call 3: Post-delivery revision -> append 3rd dimension '冷启动与扩容弹性'
          return makeSseResponse([
            JSON.stringify({
              mode: 'plan_revision',
              reply: '好的，我为你生成方案 v2：保留已完成的数据基础，新增「冷启动与扩容弹性」维度并重出三维对比报告。',
              planRevision: {
                summary: '追加「冷启动与扩容弹性」对比维度，升级为方案 v2',
                impactSummary: '保留已完成的历史基础步骤，替换原二维报告步骤为三维对比报告，无需重头开始。',
                newGoal: '对比两份部署方案材料的成本、运维复杂度与冷启动与扩容弹性，输出带来源引用的三维对比报告',
                newAcceptanceCriteria: [
                  '结论必须带有明确来源引用',
                  '覆盖成本、运维复杂度、冷启动与扩容弹性三个对比维度',
                ],
                reuseStepKeys: ['step-1'],
                cancelStepKeys: ['step-2'],
                supersedeStepKeys: [],
                addedDimensions: ['冷启动与扩容弹性'],
                addSteps: [
                  {
                    title: '撰写三维对比报告（新增冷启动与扩容弹性）',
                    intensity: 'standard',
                    dependsOnStepIndexes: [],
                    requiredRoleRef: 'analyst.comparison',
                    dimensions: ['成本', '运维复杂度', '冷启动与扩容弹性'],
                    acceptanceCriteria: ['报告带来源引用并覆盖成本、运维复杂度与冷启动与扩容弹性'],
                  },
                ],
              },
            }),
          ]);
        },
      });

      const mcpGateway = new ManagedMcpGateway();
      const app = createOpcServer({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        embeddingProvider,
      });
      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        embeddingProvider,
        options: { enabled: true, autoStart: false },
      });

      try {
        // 1. Open inbox & verify Q&A creates ZERO tasks
        const threadsRes = await app.inject({
          method: 'GET',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        const inboxId = (threadsRes.json() as { inboxThread: { threadId: string } }).inboxThread
          .threadId;

        const qaRequestId = randomUUID();
        const qaRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: qaRequestId,
            threadId: inboxId,
            messages: [{ role: 'user', content: 'Serverless 和自建 Docker 一般怎么选？' }],
          },
        });
        expect(qaRes.statusCode).toBe(200);
        expect((qaRes.json() as { mode: string }).mode).toBe('qa');
        // Scenario 9: duplicate requestId submission must replay idempotently without duplicating messages or tasks!
        const qaDupRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: qaRequestId,
            threadId: inboxId,
            messages: [{ role: 'user', content: 'Serverless 和自建 Docker 一般怎么选？' }],
          },
        });
        expect(qaDupRes.statusCode).toBe(200);
        expect((qaDupRes.json() as { assistantMessageId?: string }).assistantMessageId).toBe(
          (qaRes.json() as { assistantMessageId?: string }).assistantMessageId,
        );
        const taskCountAfterQa = (await pool.query<{ c: string }>('SELECT COUNT(*) AS c FROM opc.task WHERE company_id = $1', [co.companyId])).rows[0]!.c;
        expect(Number(taskCountAfterQa)).toBe(0);

        // 2. Upload 2 text materials (option-a.md & option-b.md)
        const upA = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${co.founderToken}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': encodeURIComponent('option-a.md'),
            'x-opc-mime-type': 'text/markdown',
            'x-opc-thread-id': inboxId,
          },
          payload: Buffer.from(DOC_A_TEXT, 'utf8'),
        });
        expect(upA.statusCode).toBe(201);
        const attAId = (upA.json() as { attachment: { attachmentId: string } }).attachment.attachmentId;

        const upB = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${co.founderToken}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': encodeURIComponent('option-b.md'),
            'x-opc-mime-type': 'text/markdown',
            'x-opc-thread-id': inboxId,
          },
          payload: Buffer.from(DOC_B_TEXT, 'utf8'),
        });
        expect(upB.statusCode).toBe(201);
        const attBId = (upB.json() as { attachment: { attachmentId: string } }).attachment.attachmentId;

        // 3. Express business goal -> generates validated 2-step proposal (T0 + T2)
        const propChat = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: inboxId,
            attachmentIds: [attAId, attBId],
            messages: [{ role: 'user', content: '请对比这两份部署方案材料的成本和运维复杂度，输出带来源的对比报告' }],
          },
        });
        expect(propChat.statusCode).toBe(200);
        const propJson = propChat.json() as {
          mode: string;
          assistantMessageId: string;
          proposalId: string;
          publicProposal: Record<string, unknown>;
        };
        expect(propJson.mode).toBe('proposal');

        // 4. Server-orchestrated dispatch -> binds attachments, creates plan_version=1, sets READY
        const dispRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/threads/${inboxId}/dispatch-proposal`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            sourceMessageId: propJson.assistantMessageId,
            proposalId: propJson.proposalId,
            draft: propJson.publicProposal,
            attachmentIds: [attAId, attBId],
          },
        });
        expect(dispRes.statusCode).toBe(200);
        const disp = dispRes.json() as { taskId: string; taskThreadId: string; taskStatus: string };
        expect(disp.taskStatus).toBe('READY');

        // Verify opc.plan_version v1 ACTIVE was recorded & Step 1 is validated T0 text.analyze_sources!
        const pv1Rows = await pool.query<{ version_num: number; status: string }>(
          'SELECT version_num, status FROM opc.plan_version WHERE company_id = $1 AND task_id = $2',
          [co.companyId, disp.taskId],
        );
        expect(pv1Rows.rows.some((r) => r.version_num === 1 && r.status === 'ACTIVE')).toBe(true);

        const stepRows = await pool.query<{ step_key: string; execution_tier: string; capability_ref: string | null }>(
          'SELECT step_key, execution_tier, capability_ref FROM opc.step WHERE company_id = $1 AND task_id = $2 ORDER BY created_at ASC',
          [co.companyId, disp.taskId],
        );
        const step1Key = stepRows.rows[0]!.step_key;
        const step2Key = stepRows.rows[1]!.step_key;
        expect(stepRows.rows[0]!.execution_tier).toBe('T0');
        expect(stepRows.rows[0]!.capability_ref).toBe('text.analyze_sources');

        // 5. Tick 1: executes real T0 text.analyze_sources AND auto-verifies PASS via distinct SoD verifier!
        const tick1 = await runtime.tick();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(1);
        const step1AfterTick1 = (
          await pool.query<{ status: string }>(
            `SELECT status FROM opc.step WHERE company_id = $1 AND task_id = $2 AND step_key = $3`,
            [co.companyId, disp.taskId, step1Key],
          )
        ).rows[0]!;
        expect(step1AfterTick1.status).toBe('SUCCEEDED');

        // 6. Tick 2: HR-compiled analyst agent executes Step 2 with authorized memory (ZERO private/rival leak!)
        const tick2 = await runtime.tick();
        expect(tick2.errors).toEqual([]);
        expect(tick2.executedSteps).toBe(1);
        expect(workerPromptLogs.length).toBe(1);
        expect(workerPromptLogs[0]).toContain('[EXECUTOR_ROLE_AND_BOUNDARIES]');
        expect(workerPromptLogs[0]).toContain('analyst.comparison');
        expect(workerPromptLogs[0]).toContain('policy://infra-budget-2026');
        expect(workerPromptLogs[0]).not.toContain('TOP_SECRET_PRIVATE_NOTE_DO_NOT_LEAK');
        expect(workerPromptLogs[0]).not.toContain('CROSS_TENANT_SECRET_DO_NOT_LEAK');

        // Verify Step 2 deliverable has sources, acceptanceChecks, cost, planVersion=1, and matched HR agent in diagnostics!
        const delivV1 = await app.inject({
          method: 'GET',
          url: `/api/tasks/${disp.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(delivV1.statusCode).toBe(200);
        const d1 = delivV1.json() as {
          status: string;
          version: number;
          planVersion: number;
          statusNarrative: { completedSummary: string; nextSummary: string };
          steps: Array<{
            stepId: string;
            reviewStatus: string;
            sources: Array<{ kind: string; title: string; sourceRef?: string | null }>;
            acceptanceChecks: Array<{ status: string }>;
            diagnostics: { executorRole: string | null };
          }>;
        };
        expect(d1.status).toBe('VERIFYING');
        expect(d1.planVersion).toBe(1);
        expect(d1.statusNarrative.completedSummary).toBeTruthy();
        const step2View = d1.steps[1]!;
        expect(step2View.reviewStatus).toBe('PENDING_REVIEW');
        expect(step2View.diagnostics.executorRole).toBe('analyst.comparison');
        expect(step2View.sources.some((s) => s.kind === 'memory' && s.sourceRef === 'policy://infra-budget-2026')).toBe(true);
        expect(step2View.sources.some((s) => JSON.stringify(s).includes('TOP_SECRET_PRIVATE_NOTE'))).toBe(false);
        expect(step2View.acceptanceChecks.some((c) => c.status === 'AUTO_PASSED')).toBe(true);

        // Verify selected executor in opc.step_execution_diagnostic is the HR agent principal!
        const diagRow = (
          await pool.query<{ executor_principal_id: string | null; executor_role_ref: string | null }>(
            `SELECT executor_principal_id, executor_role_ref
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC LIMIT 1`,
            [co.companyId, step2View.stepId],
          )
        ).rows[0]!;
        expect(diagRow.executor_principal_id).toBe(hrAgentPrincipalId);
        expect(diagRow.executor_role_ref).toBe('analyst.comparison');

        // 7. User appends 3rd comparison dimension ('冷启动与扩容弹性') in the task thread!
        const revChat = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: disp.taskThreadId,
            messages: [{ role: 'user', content: '请再追加一个「冷启动与扩容弹性」对比维度并更新报告' }],
          },
        });
        expect(revChat.statusCode).toBe(200);
        const revJson = revChat.json() as {
          mode: string;
          planRevision: {
            revisionId: string;
            baseTaskVersion: number;
            basePlanVersion: number;
            summary: string;
            newGoal?: string | null;
            newAcceptanceCriteria?: string[];
            reuseStepKeys: string[];
            cancelStepKeys: string[];
            supersedeStepKeys: string[];
            willInvalidateApprovals?: boolean;
            addSteps: Array<Record<string, unknown>>;
          };
        };
        expect(revJson.mode).toBe('plan_revision');
        const flagshipRev = revJson.planRevision;
        expect(typeof flagshipRev.revisionId).toBe('string');

        // Apply plan revision -> plan_version=2, reuses step-1, cancels step-2, adds step-3!
        const replanRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${disp.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: flagshipRev.baseTaskVersion,
            expectedPlanVersion: flagshipRev.basePlanVersion,
            revisionId: flagshipRev.revisionId,
            changeSummary: flagshipRev.summary,
            ...(flagshipRev.newGoal !== undefined ? { newGoal: flagshipRev.newGoal } : {}),
            ...(flagshipRev.newAcceptanceCriteria !== undefined
              ? { newAcceptanceCriteria: flagshipRev.newAcceptanceCriteria }
              : {}),
            reuseStepKeys: flagshipRev.reuseStepKeys,
            cancelStepKeys: flagshipRev.cancelStepKeys,
            supersedeStepKeys: flagshipRev.supersedeStepKeys,
            addSteps: flagshipRev.addSteps,
            ...(flagshipRev.willInvalidateApprovals
              ? { invalidateAllPendingApprovals: true }
              : {}),
            idempotencyKey: `replan-v2:${randomUUID()}`,
          },
        });
        expect(replanRes.statusCode).toBe(200);
        const replanBody = replanRes.json() as { planVersion: number; status: string };
        expect(replanBody.planVersion).toBe(2);
        expect(replanBody.status).toBe('ACTIVE');

        // 8. Tick 3 executes the new v2 step (reusing Step 1 without re-running it!)
        const tick3 = await runtime.tick();
        expect(tick3.errors).toEqual([]);
        expect(tick3.executedSteps).toBe(1);
        expect(workerPromptLogs.length).toBe(2);
        expect(workerPromptLogs[1]).toContain('冷启动与扩容弹性');

        // 9. Founder approves the new v2 step & completes task -> proves cancelled step_2 does NOT block COMPLETED (F-001)!
        const delivV2 = (
          await app.inject({
            method: 'GET',
            url: `/api/tasks/${disp.taskId}/deliverables?audience=user`,
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as {
          version: number;
          planVersion: number;
          steps: Array<{ stepId: string; reviewStatus: string; resultId: string | null; deliverableText: string | null }>;
          supersededSteps: Array<{ stepId: string }>;
        };
        expect(delivV2.planVersion).toBe(2);
        expect(delivV2.supersededSteps.length).toBe(1);
        const pendingStep = delivV2.steps.find((s) => s.reviewStatus === 'PENDING_REVIEW')!;
        expect(pendingStep.deliverableText).toContain('冷启动与扩容弹性');

        await verifyStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          stepId: pendingStep.stepId as never,
          expectedResultId: pendingStep.resultId!,
          verdict: 'PASS',
          evidenceRef: 'founder:approved-v2',
          idempotencyKey: `ver-v2:${randomUUID()}`,
        });

        const delivReadyComplete = (
          await app.inject({
            method: 'GET',
            url: `/api/tasks/${disp.taskId}/deliverables?audience=user`,
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as { version: number; canCompleteTask: boolean };
        expect(delivReadyComplete.canCompleteTask).toBe(true);

        const compRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${disp.taskId}/transition`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            targetStatus: 'COMPLETED',
            expectedVersion: delivReadyComplete.version,
            idempotencyKey: `complete-v2:${randomUUID()}`,
          },
        });
        expect(compRes.statusCode).toBe(200);
        expect((compRes.json() as { status: string }).status).toBe('COMPLETED');
      } finally {
        await app.close();
      }
    });
  }, 90_000);

  it('Scenarios (3, 5, 6, 7): Clarification wait releases lease & survives restart -> resumes exact step; Replan revokes PENDING approval & blocks reuse; Rich approval preview SoD; Blocked executor/budget/T0 & Pause/Resume/Cancel', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `scn2-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Clarify & Control Co',
        founderName: 'Founder Chen',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-cc:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `cc-worker:${randomUUID()}`,
        kind: 'service',
        name: 'CC Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'action.prepare',
          'step.claim',
          'step.verify',
          'view.query',
        ],
        issueApiToken: true,
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `cc-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'CC Operating Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      // 1. Clarification wait -> releases lease -> survives server restart -> resumes exact step on answer!
      let clarifyTurn = 0;
      const clarifyGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-clarify',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          const allText = req.messages.map((m) => m.content).join('\n');
          const lastUserText =
            [...req.messages]
              .reverse()
              .find((m) => m.role === 'user')?.content ?? '';
          if (allText.includes('授权公司业务快照')) {
            const deskJson = lastUserText.includes('REVISE_SEND_MAIL_PLAN')
              ? JSON.stringify({
                  mode: 'plan_revision',
                  reply: '已生成取消旧邮件并作废待审批项的修订方案，请确认后应用。',
                  planRevision: {
                    summary: '修改邮件收件人与内容，作废旧审批',
                    impactSummary: '取消旧的发送邮件步骤并作废待审批操作，新增修订版邮件步骤。',
                    reuseStepKeys: [],
                    cancelStepKeys: ['send_mail'],
                    supersedeStepKeys: [],
                    addedDimensions: [],
                    addSteps: [{ title: '发送修订版方案邮件', intensity: 'light' }],
                  },
                })
              : JSON.stringify({
                  mode: 'approval_guidance',
                  reply: '当前有待审批的外部邮件操作，请前往右侧「待你拍板」核对具体收件人与正文内容后单独点击确认，对话中的“可以”不会自动放行审批。',
                });
            yield { type: 'chunk', delta: deskJson, index: 0 };
            yield {
              type: 'done',
              finishReason: 'stop',
              fullText: deskJson,
              usage: { inputTokens: 80, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(50n) },
              usageReported: true,
            };
            return;
          }
          clarifyTurn += 1;
          const json =
            clarifyTurn === 1
              ? JSON.stringify({
                  type: 'ask_user',
                  question: '请问报告的目标读者是技术团队还是管理层？',
                  rationale: '决定报告是否需要展开架构细节或聚焦成本与 ROI。',
                  options: ['技术团队', '管理层'],
                  resumeHint: '收到回答后将继续在当前步骤完成定制化对比报告。',
                })
              : (() => {
                  expect(allText).toContain('[USER_CLARIFICATION_ANSWERS]');
                  expect(allText).toContain('面向管理层，重点突出 ROI');
                  return JSON.stringify({
                    type: 'complete',
                    summary: '已根据管理层视角完成定制报告。',
                    outputText: '## 管理层 ROI 对比摘要\n\n基于你的补充说明，报告已聚焦年度 ROI 与运维人力节省。',
                  });
                })();
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 150, outputTokens: 80, costMicroUsd: nonNegativeMicroUsd(100n) },
            usageReported: true,
          };
        },
      };

      const mcpGateway = new ManagedMcpGateway();
      const rt1 = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: clarifyGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });

      const tClarify = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `t-clarify:${randomUUID()}`,
        title: '定制受众分析报告',
        goal: '输出针对特定受众的方案对比报告',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 'write_report', title: '撰写定制报告', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tClarify.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `t-clarify-ready:${randomUUID()}`,
      });

      // Tick 1 -> asks user & parks in WAITING with ZERO active leases!
      const cTick1 = await rt1.tick();
      expect(cTick1.errors).toEqual([]);
      const leaseAfterPark = await pool.query<{ active: boolean }>(
        'SELECT active FROM opc.lease WHERE company_id = $1 AND task_id = $2',
        [co.companyId, tClarify.result.taskId],
      );
      expect(leaseAfterPark.rows.every((r) => r.active === false)).toBe(true);

      const openClar = (
        await pool.query<{ id: string; status: string }>(
          'SELECT id, status FROM opc.clarification_request WHERE company_id = $1 AND task_id = $2',
          [co.companyId, tClarify.result.taskId],
        )
      ).rows[0]!;
      expect(openClar.status).toBe('OPEN');

      // Simulate server restart: spin up fresh app + fresh background runtime!
      const app2 = createOpcServer({ pool, bus, artifactStore, modelGateway: clarifyGateway, mcpGateway });
      const rt2 = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: clarifyGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });

      try {
        // User answers clarification via Founder Desk API -> wakes & resumes EXACT original step!
        const ansRes = await app2.inject({
          method: 'POST',
          url: `/api/founder-desk/clarifications/${openClar.id}/answer`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            answerText: '面向管理层，重点突出 ROI',
            idempotencyKey: `ans-clar:${randomUUID()}`,
          },
        });
        expect(ansRes.statusCode).toBe(200);

        // Tick after restart wakes wait + executes resumed step to VERIFYING (still ONLY 1 task!)
        const cTick2 = await rt2.tick();
        expect(cTick2.errors).toEqual([]);
        expect(cTick2.wokenWaits).toBeGreaterThanOrEqual(1);
        const cTick3 = cTick2.executedSteps === 0 ? await rt2.tick() : cTick2;
        expect(cTick3.errors).toEqual([]);

        const clarifiedDeliv = (
          await app2.inject({
            method: 'GET',
            url: `/api/tasks/${tClarify.result.taskId}/deliverables?audience=user`,
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as { status: string; steps: Array<{ deliverableText: string | null }> };
        expect(clarifiedDeliv.status).toBe('VERIFYING');
        expect(clarifiedDeliv.steps[0]!.deliverableText).toContain('ROI');

        // 2. Approval preview SoD + Replan revokes PENDING approval (F-002 / F-003 / F-013)
        const tAppr = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-appr:${randomUUID()}`,
          title: '发布并发送方案邮件',
          goal: '向客户发送正式方案邮件',
          steps: [{ stepKey: 'send_mail', title: '发送方案邮件', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tAppr.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-appr-ready:${randomUUID()}`,
        });
        const runId = randomUUID();
        await pool.query(
          `INSERT INTO opc.run (company_id, id, task_id, step_id, worker_principal_id, status)
           VALUES ($1, $2, $3, $4, $5, 'RUNNING')`,
          [co.companyId, runId, tAppr.result.taskId, tAppr.result.steps[0]!.stepId, workerSvc.result.principalId],
        );
        const prep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `prep-mail:${randomUUID()}`,
          taskId: tAppr.result.taskId,
          stepId: tAppr.result.steps[0]!.stepId,
          runId: runId as never,
          capabilityRef: 'email.send',
          businessKey: `mail:${randomUUID()}`,
          params: {
            recipient: 'client@example.com',
            subject: '旧版方案报价',
            body: '附件为旧版方案，请查收。',
          },
          requiresApproval: true,
        });

        // Eligible human reviewer sees rich businessPreview; requester service does NOT!
        const founderApprovals = (
          await app2.inject({
            method: 'GET',
            url: '/api/approvals',
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as { approvals: Array<{ approvalId: string; businessPreview?: { kind: string } | null }> };
        const matchedAppr = founderApprovals.approvals.find((a) => a.approvalId === prep.result.approvalId)!;
        expect(matchedAppr.businessPreview?.kind).toBe('email');

        const workerApprovals = (
          await app2.inject({
            method: 'GET',
            url: '/api/approvals',
            headers: { authorization: `Bearer ${workerSvc.result.apiToken!}` },
          })
        ).json() as { approvals: Array<{ approvalId: string; businessPreview?: unknown }> };
        const workerMatch = workerApprovals.approvals.find((a) => a.approvalId === prep.result.approvalId);
        expect(workerMatch?.businessPreview ?? null).toBeNull();

        // Scenario 4: vague "可以" in chat must NEVER silently bulk-approve PENDING approvals!
        const ccThreads = (
          await app2.inject({
            method: 'GET',
            url: '/api/founder-desk/threads',
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as { inboxThread: { threadId: string } };
        const vagueChat = await app2.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: ccThreads.inboxThread.threadId,
            messages: [{ role: 'user', content: '可以' }],
          },
        });
        expect(vagueChat.statusCode).toBe(200);
        const stillPendingAppr = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.approval WHERE id = $1',
            [prep.result.approvalId],
          )
        ).rows[0]!;
        expect(stillPendingAppr.status).toBe('PENDING');

        // Mid-flight replan cancels send_mail & adds revised step -> PENDING approval is REVOKED & cannot be approved!
        const openApprThreadRes = await app2.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            kind: 'task',
            taskId: tAppr.result.taskId,
          },
        });
        expect(openApprThreadRes.statusCode).toBe(200);
        const tApprThreadId = (openApprThreadRes.json() as { thread: { threadId: string } }).thread
          .threadId;

        const apprRevChat = await app2.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: tApprThreadId,
            messages: [{ role: 'user', content: 'REVISE_SEND_MAIL_PLAN' }],
          },
        });
        expect(apprRevChat.statusCode).toBe(200);
        const apprRevJson = apprRevChat.json() as {
          mode: string;
          planRevision?: {
            revisionId: string;
            baseTaskVersion: number;
            basePlanVersion: number;
            summary: string;
            reuseStepKeys: string[];
            cancelStepKeys: string[];
            supersedeStepKeys: string[];
            willInvalidateApprovals?: boolean;
            addSteps: Array<Record<string, unknown>>;
          };
        };
        expect(apprRevJson.mode).toBe('plan_revision');
        const tApprRev = apprRevJson.planRevision!;
        expect(typeof tApprRev.revisionId).toBe('string');
        expect(tApprRev.willInvalidateApprovals).toBe(true);

        const replanAppr = await app2.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tAppr.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: tApprRev.baseTaskVersion,
            expectedPlanVersion: tApprRev.basePlanVersion,
            revisionId: tApprRev.revisionId,
            changeSummary: tApprRev.summary,
            reuseStepKeys: tApprRev.reuseStepKeys,
            cancelStepKeys: tApprRev.cancelStepKeys,
            supersedeStepKeys: tApprRev.supersedeStepKeys,
            addSteps: tApprRev.addSteps,
            ...(tApprRev.willInvalidateApprovals ? { invalidateAllPendingApprovals: true } : {}),
            idempotencyKey: `replan-appr:${randomUUID()}`,
          },
        });
        expect(replanAppr.statusCode).toBe(200);
        expect((replanAppr.json() as { invalidatedApprovalIds: string[] }).invalidatedApprovalIds).toContain(
          prep.result.approvalId,
        );

        const apprDbRow = (
          await pool.query<{ status: string; revoked_by_principal_id: string | null }>(
            'SELECT status, revoked_by_principal_id FROM opc.approval WHERE id = $1',
            [prep.result.approvalId],
          )
        ).rows[0]!;
        expect(apprDbRow.status).toBe('REVOKED');
        expect(apprDbRow.revoked_by_principal_id).toBe(co.founderPrincipalId);

        // Attempting to approve revoked approval fails!
        const staleApprove = await app2.inject({
          method: 'POST',
          url: `/api/approvals/${prep.result.approvalId}/approve`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedParamsHash: prep.result.paramsHash,
            idempotencyKey: `stale-appr:${randomUUID()}`,
          },
        });
        expect([404, 409]).toContain(staleApprove.statusCode);

        // 3. Pause prevents claiming, Resume allows, Cancel returns factual summary
        const pauseRes = await app2.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tAppr.result.taskId}/pause`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: 3,
            reason: '等待法务复核',
            idempotencyKey: `pause:${randomUUID()}`,
          },
        });
        expect(pauseRes.statusCode).toBe(200);
        expect((pauseRes.json() as { paused: boolean }).paused).toBe(true);
        // Verify worker tick does NOT claim or execute paused task steps!
        const pausedTick = await rt2.tick();
        expect(pausedTick.executedSteps).toBe(0);

        const resumeRes = await app2.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tAppr.result.taskId}/resume`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: 4,
            idempotencyKey: `resume:${randomUUID()}`,
          },
        });
        expect(resumeRes.statusCode).toBe(200);
        expect((resumeRes.json() as { paused: boolean }).paused).toBe(false);

        const cancelRes = await app2.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tAppr.result.taskId}/cancel`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: 5,
            reason: '需求已取消',
            idempotencyKey: `cancel:${randomUUID()}`,
          },
        });
        expect(cancelRes.statusCode).toBe(200);
        const cancelJson = cancelRes.json() as { status: string; cancelledStepKeys: string[] };
        expect(cancelJson.status).toBe('CANCELLED');
        expect(cancelJson.cancelledStepKeys.length).toBeGreaterThanOrEqual(1);

        // 4. Explicit blocked state when assigned executor is unavailable (BLOCK policy — no silent fallback!)
        const inactiveWorker = await createPrincipal(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `inactive-w:${randomUUID()}`,
          kind: 'service',
          name: 'Unavailable Specialist',
          permissions: ['step.claim'],
        });
        await pool.query('UPDATE opc.principal SET active = false WHERE id = $1', [
          inactiveWorker.result.principalId,
        ]);

        const tBlocked = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-blocked:${randomUUID()}`,
          title: '指定专家执行测试',
          steps: [
            {
              stepKey: 'specialist_step',
              title: '由指定专家处理',
              executionTier: 'T1',
              assignedPrincipalId: inactiveWorker.result.principalId,
              fallbackPolicy: 'BLOCK',
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tBlocked.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-blocked-ready:${randomUUID()}`,
        });

        const bTick = await rt2.tick();
        expect(bTick.executedSteps).toBe(0);
        const blockedDeliv = (
          await app2.inject({
            method: 'GET',
            url: `/api/tasks/${tBlocked.result.taskId}/deliverables?audience=user`,
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as { steps: Array<{ blockedCode: string | null; blockedNextAction: string | null }> };
        expect(blockedDeliv.steps[0]!.blockedCode).toBe('ASSIGNED_EXECUTOR_UNAVAILABLE');
        expect(blockedDeliv.steps[0]!.blockedNextAction).toBeTruthy();

        // 4b. Explicit BUDGET_INSUFFICIENT blocked state when envelope cap is 0
        const zeroEnv = await openEnvelope(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `zero-env:${randomUUID()}`,
          accountId: co.budgetAccountId,
          label: 'Tiny Budget Envelope',
          capMicroUsd: microUsd(1n),
        });
        const tNoBudget = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-nobudget:${randomUUID()}`,
          title: '预算不足阻断测试',
          envelopeId: zeroEnv.result.envelopeId,
          steps: [{ stepKey: 'budget_step', title: '需要预算的推理步骤', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tNoBudget.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-nobudget-ready:${randomUUID()}`,
        });
        const nbTick = await rt2.tick();
        expect(nbTick.executedSteps).toBe(0);
        const nbDeliv = (
          await app2.inject({
            method: 'GET',
            url: `/api/tasks/${tNoBudget.result.taskId}/deliverables?audience=user`,
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as { steps: Array<{ blockedCode: string | null; blockedNextAction: string | null }> };
        expect(nbDeliv.steps[0]!.blockedCode).toBe('BUDGET_INSUFFICIENT');
        expect(nbDeliv.steps[0]!.blockedNextAction).toBeTruthy();

        // 5. Strict T0 rejection via POST /api/tasks when requireStrictT0 is true and tool/args missing
        const badT0 = await app2.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            title: 'Invalid T0 Task',
            requireStrictT0: true,
            idempotencyKey: `bad-t0:${randomUUID()}`,
            steps: [{ stepKey: 's1', title: 'Empty T0', executionTier: 'T0' }],
          },
        });
        expect(badT0.statusCode).toBe(400);
      } finally {
        await app2.close();
      }
    });
  }, 90_000);

  it('Hardening Coverage (B1/B2/B3/F-009): status_answer zero tasks; server capabilityBlockers & 400 dispatch; real durable outbound dispatch + restart replay + replan revocation; safe CANCELLED transition fences leases/handoff; GET /api/approvals projection, sub-cent precision & conflicting payment terms; receipt-backed idempotent replan retry & tampered revisionId rejection; exact gateway-parity T0; clarification attachment auth', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `hardening-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Hardening E2E Co',
        founderName: 'Founder Zhao',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-hardening:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `hardening-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Hardening Service Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
        ],
        issueApiToken: true,
      });
      const otherHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `hardening-other-human:${randomUUID()}`,
        kind: 'human',
        name: 'Other Colleague',
        permissions: ['view.query', 'task.create'],
        issueApiToken: true,
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `hardening-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Hardening Operating Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      const gateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-hardening',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          const allText = req.messages.map((m) => m.content).join('\n');
          const lastUserText =
            [...req.messages]
              .reverse()
              .find((m) => m.role === 'user')?.content ?? '';
          let json: string;
          if (allText.includes('授权公司业务快照')) {
            if (lastUserText.includes('CHECK_STATUS_ANSWER_ZERO_TASKS')) {
              json = JSON.stringify({
                mode: 'status_answer',
                reply: '当前暂无正在运行中的任务。',
                referencedTaskIds: [],
              });
            } else if (lastUserText.includes('TRIGGER_MISSING_TOOL_PROPOSAL')) {
              json = JSON.stringify({
                mode: 'proposal',
                reply: '我为您起草了网页抓取任务方案。',
                taskProposal: {
                  title: '抓取实时竞品页面',
                  goal: '使用 web.scrape_live_site 抓取竞品动态',
                  acceptanceCriteria: ['获取实时页面信息'],
                  orgName: null,
                  intensity: 'standard',
                  steps: [
                    {
                      title: '抓取实时网页',
                      executionMode: 'deterministic_tool',
                      capabilityRef: 'web.scrape_live_site',
                    },
                  ],
                },
                capabilityBlockers: [],
              });
            } else if (lastUserText.includes('TRIGGER_MISSING_ROLE_PROPOSAL')) {
              json = JSON.stringify({
                mode: 'proposal',
                reply: '我为您起草了专家分析方案。',
                taskProposal: {
                  title: '未入职专家分析',
                  goal: '由 role.nonexistent 负责输出分析',
                  acceptanceCriteria: ['输出分析报告'],
                  orgName: null,
                  intensity: 'standard',
                  steps: [
                    {
                      title: '专家深度分析',
                      intensity: 'standard',
                      requiredRoleRef: 'role.nonexistent',
                    },
                  ],
                },
                capabilityBlockers: [],
              });
            } else if (lastUserText.includes('TRIGGER_HTTP_REPLAN_REVISION')) {
              json = JSON.stringify({
                mode: 'plan_revision',
                reply: '已生成保留基础步骤并追加汇总步骤的变更方案草案，请确认后应用。',
                planRevision: {
                  summary: '追加汇总步骤',
                  impactSummary: '复用已完成基础步骤，取消待替换步骤并追加汇总步骤。',
                  reuseStepKeys: ['s1'],
                  cancelStepKeys: ['s2'],
                  supersedeStepKeys: [],
                  addedDimensions: [],
                  addSteps: [{ title: '新增汇总步骤', intensity: 'light' }],
                },
              });
            } else if (lastUserText.includes('TRIGGER_PLAN_REVISION_FOR_TAMPER_CHECK')) {
              json = JSON.stringify({
                mode: 'plan_revision',
                reply: '已为当前任务生成变更方案草案，请确认后应用。',
                planRevision: {
                  summary: '原始核准变更：追加合规核查步骤',
                  impactSummary: '保留已完成基础步骤，追加合规核查步骤。',
                  reuseStepKeys: ['s1'],
                  cancelStepKeys: [],
                  supersedeStepKeys: [],
                  addedDimensions: [],
                  addSteps: [{ title: '合规核查步骤', intensity: 'light' }],
                },
              });
            } else {
              json = JSON.stringify({
                mode: 'qa',
                reply: '收到，已了解情况。',
              });
            }
          } else {
            json = JSON.stringify({
              type: 'ask_user',
              question: '请确认补充分析范围',
              rationale: '确认边界以继续执行',
              options: ['国内', '海外'],
            });
          }
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 120, outputTokens: 60, costMicroUsd: nonNegativeMicroUsd(80n) },
            usageReported: true,
          };
        },
      };

      const mcpGateway = new ManagedMcpGateway();
      const app = createOpcServer({ pool, bus, artifactStore, modelGateway: gateway, mcpGateway });
      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: gateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });

      try {
        const threadsRes = await app.inject({
          method: 'GET',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(threadsRes.statusCode).toBe(200);
        const inboxId = (threadsRes.json() as { inboxThread: { threadId: string } }).inboxThread
          .threadId;

        // (a) status_answer intent creates ZERO tasks
        const tasksBeforeStatus = Number(
          (
            await pool.query<{ c: string }>(
              'SELECT COUNT(*) AS c FROM opc.task WHERE company_id = $1',
              [co.companyId],
            )
          ).rows[0]!.c,
        );
        const statusChatRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: inboxId,
            messages: [{ role: 'user', content: 'CHECK_STATUS_ANSWER_ZERO_TASKS' }],
          },
        });
        expect(statusChatRes.statusCode).toBe(200);
        expect((statusChatRes.json() as { mode: string }).mode).toBe('status_answer');
        const tasksAfterStatus = Number(
          (
            await pool.query<{ c: string }>(
              'SELECT COUNT(*) AS c FROM opc.task WHERE company_id = $1',
              [co.companyId],
            )
          ).rows[0]!.c,
        );
        expect(tasksAfterStatus).toBe(tasksBeforeStatus);

        // (b) Missing-capability proposals (nonexistent tool & nonexistent HR role) produce server capabilityBlockers & block dispatch (HTTP 400)
        for (const trigger of ['TRIGGER_MISSING_TOOL_PROPOSAL', 'TRIGGER_MISSING_ROLE_PROPOSAL']) {
          const capChatRes = await app.inject({
            method: 'POST',
            url: '/api/founder-desk/chat',
            headers: { authorization: `Bearer ${co.founderToken}` },
            payload: {
              requestId: randomUUID(),
              threadId: inboxId,
              messages: [{ role: 'user', content: trigger }],
            },
          });
          expect(capChatRes.statusCode).toBe(200);
          const capJson = capChatRes.json() as {
            mode: string;
            assistantMessageId?: string;
            proposalId?: string;
            canDispatch?: boolean;
            publicProposal?: Record<string, unknown> & { canDispatch?: boolean };
            capabilityBlockers?: Array<{ capability: string; reason: string; alternative: string }>;
          };
          expect(capJson.mode).toBe('proposal');
          expect(Array.isArray(capJson.capabilityBlockers)).toBe(true);
          expect(capJson.capabilityBlockers!.length).toBeGreaterThanOrEqual(1);
          const expectedMissingRef =
            trigger === 'TRIGGER_MISSING_TOOL_PROPOSAL'
              ? 'web.scrape_live_site'
              : 'role.nonexistent';
          expect(JSON.stringify(capJson.capabilityBlockers)).toContain(expectedMissingRef);
          const resolvedCanDispatch = capJson.canDispatch ?? capJson.publicProposal?.canDispatch;
          expect(resolvedCanDispatch).toBe(false);

          if (capJson.assistantMessageId && capJson.proposalId && capJson.publicProposal) {
            const blockedDisp = await app.inject({
              method: 'POST',
              url: `/api/founder-desk/threads/${inboxId}/dispatch-proposal`,
              headers: { authorization: `Bearer ${co.founderToken}` },
              payload: {
                sourceMessageId: capJson.assistantMessageId,
                proposalId: capJson.proposalId,
                draft: capJson.publicProposal,
              },
            });
            expect(blockedDisp.statusCode).toBe(400);
          }
        }
        const tasksAfterBlocked = Number(
          (
            await pool.query<{ c: string }>(
              'SELECT COUNT(*) AS c FROM opc.task WHERE company_id = $1',
              [co.companyId],
            )
          ).rows[0]!.c,
        );
        expect(tasksAfterBlocked).toBe(tasksBeforeStatus);

        // (g) Exact gateway-parity default strict T0 validation WITHOUT requireStrictT0: true
        const bareT0Res = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            title: 'Default Strict T0 Missing Capability',
            idempotencyKey: `default-strict-bare:${randomUUID()}`,
            steps: [{ stepKey: 's1', title: 'Bare T0', executionTier: 'T0' }],
          },
        });
        expect(bareT0Res.statusCode).toBe(400);

        const emptyArgsT0Res = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            title: 'Default Strict T0 Empty Analyze Input',
            idempotencyKey: `default-strict-empty:${randomUUID()}`,
            steps: [
              {
                stepKey: 's1',
                title: 'Empty Analyze Sources',
                executionTier: 'T0',
                capabilityRef: 'text.analyze_sources',
                input: {},
              },
            ],
          },
        });
        expect(emptyArgsT0Res.statusCode).toBe(400);

        const rawAttachmentAnalyzeT0Res = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            title: 'Raw POST /api/tasks Rejects text.analyze_sources attachmentIds',
            idempotencyKey: `default-strict-raw-att:${randomUUID()}`,
            steps: [
              {
                stepKey: 's1',
                title: 'Analyze Unbound Attachments',
                executionTier: 'T0',
                capabilityRef: 'text.analyze_sources',
                input: {
                  arguments: {
                    attachmentIds: [randomUUID()],
                    dimensions: ['成本'],
                  },
                },
              },
            ],
          },
        });
        expect(rawAttachmentAnalyzeT0Res.statusCode).toBe(400);
        expect(
          (rawAttachmentAnalyzeT0Res.json() as { error?: { code?: string } }).error?.code,
        ).toBe('VALIDATION_ERROR');

        const emptySourcesAnalyzeT0Res = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            title: 'Reject text.analyze_sources Empty sources Array',
            idempotencyKey: `default-strict-empty-sources:${randomUUID()}`,
            steps: [
              {
                stepKey: 's1',
                title: 'Empty Sources Array',
                executionTier: 'T0',
                capabilityRef: 'text.analyze_sources',
                input: {
                  arguments: {
                    sources: [],
                    dimensions: ['成本'],
                  },
                },
              },
            ],
          },
        });
        expect(emptySourcesAnalyzeT0Res.statusCode).toBe(400);
        expect(
          (emptySourcesAnalyzeT0Res.json() as { error?: { code?: string } }).error?.code,
        ).toBe('VALIDATION_ERROR');

        const emptyMathSumT0Res = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            title: 'Reject math.sum Empty numbers Array',
            idempotencyKey: `default-strict-empty-math:${randomUUID()}`,
            steps: [
              {
                stepKey: 's1',
                title: 'Empty Math Sum',
                executionTier: 'T0',
                capabilityRef: 'math.sum',
                input: {
                  arguments: {
                    numbers: [],
                  },
                },
              },
            ],
          },
        });
        expect(emptyMathSumT0Res.statusCode).toBe(400);
        expect((emptyMathSumT0Res.json() as { error?: { code?: string } }).error?.code).toBe(
          'VALIDATION_ERROR',
        );

        // (e) GET /api/approvals omits raw params for ALL callers; incomplete payment preview,
        // exact sub-cent amountMicroUsd precision (1.234567, NOT rounded to 1.23), and conflicting-terms guard
        const tPay = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-pay:${randomUUID()}`,
          title: 'Payment Approval Preview Hardening Task',
          steps: [{ stepKey: 'pay_step', title: '准备付款动作', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tPay.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-pay-ready:${randomUUID()}`,
        });
        const payClaim = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: tPay.result.steps[0]!.stepId,
          leaseTtlMs: 300_000,
          idempotencyKey: `t-pay-claim:${randomUUID()}`,
        });
        const payPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `prep-pay-incomplete:${randomUUID()}`,
          taskId: tPay.result.taskId,
          stepId: tPay.result.steps[0]!.stepId,
          runId: payClaim.result.runId,
          capabilityRef: 'payment.transfer',
          businessKey: `pay-incomplete:${randomUUID()}`,
          params: {
            memo: '供应商尾款',
            secretToken: 'sk-secret-must-never-leak',
          },
          requiresApproval: true,
        });
        const subCentPayPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `prep-pay-subcent:${randomUUID()}`,
          taskId: tPay.result.taskId,
          stepId: tPay.result.steps[0]!.stepId,
          runId: payClaim.result.runId,
          capabilityRef: 'payment.transfer',
          businessKey: `pay-subcent:${randomUUID()}`,
          params: {
            recipient: 'Cloud Vendor',
            amountMicroUsd: '1234567',
            currency: 'USD',
          },
          requiresApproval: true,
        });
        const conflictPayPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `prep-pay-conflict:${randomUUID()}`,
          taskId: tPay.result.taskId,
          stepId: tPay.result.steps[0]!.stepId,
          runId: payClaim.result.runId,
          capabilityRef: 'payment.transfer',
          businessKey: `pay-conflict:${randomUUID()}`,
          params: {
            recipient: 'Vendor A',
            payee: 'Vendor B',
            amount: 100,
            total: 200,
            currency: 'USD',
          },
          requiresApproval: true,
        });
        const emailShapeCurrencyConflictPayPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `prep-pay-email-shape-eur:${randomUUID()}`,
          taskId: tPay.result.taskId,
          stepId: tPay.result.steps[0]!.stepId,
          runId: payClaim.result.runId,
          capabilityRef: 'payment.transfer',
          businessKey: `pay-email-shape-eur:${randomUUID()}`,
          params: {
            recipient: 'vendor@example.com',
            subject: 'Invoice #999',
            body: 'Wire transfer',
            amountMicroUsd: '1000000',
            currency: 'EUR',
          },
          requiresApproval: true,
        });
        const emailShapeMissingAmountPayPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `prep-pay-email-shape-missing:${randomUUID()}`,
          taskId: tPay.result.taskId,
          stepId: tPay.result.steps[0]!.stepId,
          runId: payClaim.result.runId,
          capabilityRef: 'payment.transfer',
          businessKey: `pay-email-shape-missing:${randomUUID()}`,
          params: {
            recipient: 'vendor@example.com',
            subject: 'Invoice #1000',
            body: 'Missing amount',
          },
          requiresApproval: true,
        });

        const founderPayApprs = (
          await app.inject({
            method: 'GET',
            url: '/api/approvals',
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as {
          approvals: Array<
            Record<string, unknown> & {
              approvalId: string;
              businessPreview?: {
                kind: string;
                title?: string;
                fields?: Array<{ label: string; value: string }>;
                incomplete?: boolean;
                missingTerms?: string[];
              } | null;
            }
          >;
        };
        const founderPayMatch = founderPayApprs.approvals.find(
          (a) => a.approvalId === payPrep.result.approvalId,
        )!;
        expect(founderPayMatch).toBeDefined();
        expect('params' in founderPayMatch).toBe(false);
        expect(founderPayMatch['params']).toBeUndefined();
        expect(JSON.stringify(founderPayMatch)).not.toContain('sk-secret-must-never-leak');
        expect(founderPayMatch.businessPreview?.kind).toBe('payment');
        expect(founderPayMatch.businessPreview?.incomplete).toBe(true);

        const subCentPayMatch = founderPayApprs.approvals.find(
          (a) => a.approvalId === subCentPayPrep.result.approvalId,
        )!;
        expect(subCentPayMatch).toBeDefined();
        expect('params' in subCentPayMatch).toBe(false);
        expect(subCentPayMatch.businessPreview?.kind).toBe('payment');
        expect(subCentPayMatch.businessPreview?.incomplete).not.toBe(true);
        const subCentAmountField = subCentPayMatch.businessPreview?.fields?.find(
          (f) => f.label === '金额与币种',
        );
        expect(subCentAmountField?.value).toContain('1.234567');
        expect(subCentPayMatch.businessPreview?.title).toContain('1.234567');
        expect(subCentAmountField?.value).not.toMatch(/\$?1\.23(?!4567)/);
        expect(subCentAmountField?.value).not.toMatch(/\$?1\.24(?:\b|\s|$)/);

        const conflictPayMatch = founderPayApprs.approvals.find(
          (a) => a.approvalId === conflictPayPrep.result.approvalId,
        )!;
        expect(conflictPayMatch).toBeDefined();
        expect('params' in conflictPayMatch).toBe(false);
        expect(conflictPayMatch.businessPreview?.kind).toBe('payment');
        expect(conflictPayMatch.businessPreview?.incomplete).toBe(true);
        expect(Array.isArray(conflictPayMatch.businessPreview?.missingTerms)).toBe(true);
        expect(conflictPayMatch.businessPreview!.missingTerms!.length).toBeGreaterThan(0);

        for (const extraPayPrep of [
          emailShapeCurrencyConflictPayPrep,
          emailShapeMissingAmountPayPrep,
        ]) {
          const extraPayMatch = founderPayApprs.approvals.find(
            (a) => a.approvalId === extraPayPrep.result.approvalId,
          )!;
          expect(extraPayMatch).toBeDefined();
          expect('params' in extraPayMatch).toBe(false);
          expect(extraPayMatch.businessPreview?.kind).toBe('payment');
          expect(extraPayMatch.businessPreview?.incomplete).toBe(true);
          expect(Array.isArray(extraPayMatch.businessPreview?.missingTerms)).toBe(true);
          expect(extraPayMatch.businessPreview!.missingTerms!.length).toBeGreaterThan(0);
        }

        const workerPayApprs = (
          await app.inject({
            method: 'GET',
            url: '/api/approvals',
            headers: { authorization: `Bearer ${workerSvc.result.apiToken!}` },
          })
        ).json() as {
          approvals: Array<
            Record<string, unknown> & { approvalId: string; businessPreview?: unknown }
          >;
        };
        const workerPayMatch = workerPayApprs.approvals.find(
          (a) => a.approvalId === payPrep.result.approvalId,
        )!;
        expect(workerPayMatch).toBeDefined();
        expect('params' in workerPayMatch).toBe(false);
        expect(workerPayMatch['params']).toBeUndefined();
        expect(workerPayMatch.businessPreview ?? null).toBeNull();

        // (c) Real production OpcServerBackgroundRuntime + AgentHarness durable action dispatch:
        // approval-wait -> approve -> dispatch -> mid-step crash -> runtime restart -> ZERO duplicate outbound & ZERO renewed approval;
        // AND ACTIVE approval invalidated by replanTask is REVOKED with ZERO outbound calls & ZERO dispatch attempts
        const tProdApproval = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-prod-approval:${randomUUID()}`,
          title: 'Production Runtime Approval Dispatch Task',
          envelopeId: env.result.envelopeId,
          steps: [
            {
              stepKey: 'dispatch_step',
              title: '执行已授权外部动作',
              executionTier: 'T1',
              maxRetries: 3,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tProdApproval.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-prod-approval-ready:${randomUUID()}`,
        });

        const prodBusinessKey = `prod-mail:${randomUUID()}`;
        const dispatchedKeys: string[] = [];
        const observableAdapter: ExternalActionAdapterPort = {
          async dispatch(req) {
            dispatchedKeys.push(req.businessKey);
            return {
              providerAccount: 'mock-smtp',
              receiptKey: `smtp-receipt:${req.dispatchAttemptId}`,
              evidence: { delivered: true, businessKey: req.businessKey },
            };
          },
        };

        let prodModelCalls = 0;
        const prodGateway: ModelGatewayPort = {
          describe: () => ({
            providerId: 'mock-prod-dispatch',
            modelId: 'codex/gpt-6-luna',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: true,
            maxContextTokens: 128_000,
            maxOutputTokens: 4_096,
          }),
          async *invokeStream(_req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
            prodModelCalls += 1;
            if (prodModelCalls === 2) {
              throw new Error('simulated_crash_after_dispatch');
            }
            const json =
              prodModelCalls === 1
                ? JSON.stringify({
                    type: 'prepare_action',
                    capabilityRef: 'email.send',
                    businessKey: prodBusinessKey,
                    params: {
                      recipient: 'ops@example.com',
                      subject: 'Launch',
                      body: 'Deploy confirmed.',
                    },
                    requiresApproval: true,
                  })
                : JSON.stringify({
                    type: 'complete',
                    summary: '邮件已发送',
                    outputText: '已确认发送上线通知',
                  });
            yield { type: 'chunk', delta: json, index: 0 };
            yield {
              type: 'done',
              finishReason: 'stop',
              fullText: json,
              usage: { inputTokens: 120, outputTokens: 60, costMicroUsd: nonNegativeMicroUsd(80n) },
              usageReported: true,
            };
          },
        };

        const rtProd1 = new OpcServerBackgroundRuntime({
          pool,
          bus,
          artifactStore,
          modelGateway: prodGateway,
          mcpGateway,
          actionAdapter: observableAdapter,
          options: { enabled: true, autoStart: false },
        });

        // Tick 1: model requests prepare_action(requiresApproval: true) -> step parks in WAITING, ZERO outbound dispatch
        const prodTick1 = await rtProd1.tick();
        expect(prodTick1.errors).toEqual([]);
        expect(prodTick1.executedSteps).toBe(1);
        expect(dispatchedKeys).toEqual([]);

        const prodStepId = tProdApproval.result.steps[0]!.stepId;
        const prodStepRow1 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [co.companyId, prodStepId],
          )
        ).rows[0]!;
        expect(prodStepRow1.status).toBe('WAITING');

        const prodWaitRows1 = await pool.query<{ state: string; match_event_type: string | null }>(
          `SELECT state, match_event_type
           FROM opc.wait_registration
           WHERE company_id = $1 AND step_id = $2`,
          [co.companyId, prodStepId],
        );
        expect(prodWaitRows1.rows).toHaveLength(1);
        expect(prodWaitRows1.rows[0]!.state).toBe('PENDING');
        expect(prodWaitRows1.rows[0]!.match_event_type).toBe('action.approved');

        const prodIntentRow = (
          await pool.query<{ id: string; params_hash: string }>(
            `SELECT id, params_hash
             FROM opc.action_intent
             WHERE company_id = $1 AND step_id = $2`,
            [co.companyId, prodStepId],
          )
        ).rows[0]!;
        const prodApprRows1 = await pool.query<{ id: string; status: string }>(
          `SELECT id, status
           FROM opc.approval
           WHERE company_id = $1 AND action_intent_id = $2`,
          [co.companyId, prodIntentRow.id],
        );
        expect(prodApprRows1.rows).toHaveLength(1);
        expect(prodApprRows1.rows[0]!.status).toBe('PENDING');

        // Founder approves -> ACTIVE
        const prodApprRes = await approveAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          approvalId: prodApprRows1.rows[0]!.id as never,
          expectedParamsHash: prodIntentRow.params_hash,
          idempotencyKey: `prod-approve:${randomUUID()}`,
        });
        expect(prodApprRes.result.status).toBe('ACTIVE');

        // Tick 2: wait wakes -> runtime commits/handoffs/dispatches outbound action -> simulated crash BEFORE submitStepResult
        const prodTick2 = await rtProd1.tick();
        expect(prodTick2.wokenWaits).toBeGreaterThanOrEqual(1);
        expect(prodTick2.errors.some((e) => e.includes('simulated_crash_after_dispatch'))).toBe(
          true,
        );
        expect(dispatchedKeys).toEqual([prodBusinessKey]);

        const prodEffectsAfterCrash = await pool.query<{ id: string }>(
          `SELECT id FROM opc.external_effect WHERE company_id = $1 AND action_intent_id = $2`,
          [co.companyId, prodIntentRow.id],
        );
        expect(prodEffectsAfterCrash.rows).toHaveLength(1);

        const prodApprRowsAfterCrash = await pool.query<{ id: string; status: string }>(
          `SELECT id, status
           FROM opc.approval
           WHERE company_id = $1 AND action_intent_id = $2`,
          [co.companyId, prodIntentRow.id],
        );
        expect(prodApprRowsAfterCrash.rows).toHaveLength(1);
        expect(prodApprRowsAfterCrash.rows[0]!.status).toBe('EXHAUSTED');

        // Simulate lease expiry & fresh runtime restart -> reclaims lease, completes step with ZERO duplicate outbound call!
        await pool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '1 second'
           WHERE company_id = $1 AND task_id = $2 AND active = true`,
          [co.companyId, tProdApproval.result.taskId],
        );
        const rtProd2 = new OpcServerBackgroundRuntime({
          pool,
          bus: new CommandBus(pool),
          artifactStore,
          modelGateway: prodGateway,
          mcpGateway,
          actionAdapter: observableAdapter,
          options: { enabled: true, autoStart: false },
        });
        const prodTick3 = await rtProd2.tick();
        expect(prodTick3.errors).toEqual([]);
        expect(prodTick3.executedSteps).toBe(1);

        const prodStepAfterRestart = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [co.companyId, prodStepId],
          )
        ).rows[0]!;
        expect(prodStepAfterRestart.status).toBe('VERIFYING');
        expect(dispatchedKeys).toEqual([prodBusinessKey]);

        const prodApprRowsAfterRestart = await pool.query<{ id: string }>(
          'SELECT id FROM opc.approval WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, prodIntentRow.id],
        );
        expect(prodApprRowsAfterRestart.rows).toHaveLength(1);
        const prodEffectsAfterRestart = await pool.query<{ id: string }>(
          'SELECT id FROM opc.external_effect WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, prodIntentRow.id],
        );
        expect(prodEffectsAfterRestart.rows).toHaveLength(1);

        // Sub-scenario 2: Production revocation after ACTIVE approval -> ZERO outbound calls & ZERO dispatch attempts
        const tProdRevoke = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-prod-revoke:${randomUUID()}`,
          title: 'Production Runtime Revocation Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: '发送公告邮件', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tProdRevoke.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-prod-revoke-ready:${randomUUID()}`,
        });

        const revokeBusinessKey = `revoke-active:${randomUUID()}`;
        const revokeDispatchedKeys: string[] = [];
        const revokeAdapter: ExternalActionAdapterPort = {
          async dispatch(req) {
            revokeDispatchedKeys.push(req.businessKey);
            return {
              providerAccount: 'mock-smtp',
              receiptKey: `smtp-receipt:${req.dispatchAttemptId}`,
              evidence: { delivered: true },
            };
          },
        };

        let revokeModelCalls = 0;
        const revokeGateway: ModelGatewayPort = {
          describe: () => ({
            providerId: 'mock-prod-revoke',
            modelId: 'codex/gpt-6-luna',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: true,
            maxContextTokens: 128_000,
            maxOutputTokens: 4_096,
          }),
          async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
            revokeModelCalls += 1;
            const allText = req.messages.map((m) => m.content).join('\n');
            if (revokeModelCalls === 2) {
              expect(allText).toContain('was NOT dispatched');
              expect(allText).toMatch(/REVOKED|CANCELLED/);
            }
            const json =
              revokeModelCalls === 1
                ? JSON.stringify({
                    type: 'prepare_action',
                    capabilityRef: 'email.send',
                    businessKey: revokeBusinessKey,
                    params: {
                      recipient: 'all@example.com',
                      subject: 'Old Notice',
                      body: 'Deprecated',
                    },
                    requiresApproval: true,
                  })
                : JSON.stringify({
                    type: 'complete',
                    summary: '检测到审批已作废，未执行外部发送',
                    outputText: '已终止旧邮件发送动作，未产生任何外部请求。',
                  });
            yield { type: 'chunk', delta: json, index: 0 };
            yield {
              type: 'done',
              finishReason: 'stop',
              fullText: json,
              usage: { inputTokens: 120, outputTokens: 60, costMicroUsd: nonNegativeMicroUsd(80n) },
              usageReported: true,
            };
          },
        };

        const rtRevoke1 = new OpcServerBackgroundRuntime({
          pool,
          bus,
          artifactStore,
          modelGateway: revokeGateway,
          mcpGateway,
          actionAdapter: revokeAdapter,
          options: { enabled: true, autoStart: false },
        });
        const rTick1 = await rtRevoke1.tick();
        expect(rTick1.errors).toEqual([]);
        expect(rTick1.executedSteps).toBe(1);
        expect(revokeDispatchedKeys).toEqual([]);

        const revokeStepId = tProdRevoke.result.steps[0]!.stepId;
        const revokeStepRow1 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [co.companyId, revokeStepId],
          )
        ).rows[0]!;
        expect(revokeStepRow1.status).toBe('WAITING');

        const revokeIntentRow = (
          await pool.query<{ id: string; params_hash: string }>(
            'SELECT id, params_hash FROM opc.action_intent WHERE company_id = $1 AND step_id = $2',
            [co.companyId, revokeStepId],
          )
        ).rows[0]!;
        const revokeApprRow = (
          await pool.query<{ id: string; status: string }>(
            'SELECT id, status FROM opc.approval WHERE company_id = $1 AND action_intent_id = $2',
            [co.companyId, revokeIntentRow.id],
          )
        ).rows[0]!;
        expect(revokeApprRow.status).toBe('PENDING');

        // Approve -> ACTIVE (action.approved emitted in outbox)
        const revokeApprRes = await approveAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          approvalId: revokeApprRow.id as never,
          expectedParamsHash: revokeIntentRow.params_hash,
          idempotencyKey: `prod-revoke-approve:${randomUUID()}`,
        });
        expect(revokeApprRes.result.status).toBe('ACTIVE');

        // BEFORE tick runs, replanTask with reuseStepKeys: ['s1'] & invalidateAllPendingApprovals: true revokes ACTIVE approval!
        const tProdRevokeVer = Number(
          (
            await pool.query<{ version: string | number }>(
              'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
              [co.companyId, tProdRevoke.result.taskId],
            )
          ).rows[0]!.version,
        );
        const replanRevokeRes = await replanTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          proposerPrincipalId: workerSvc.result.principalId,
          taskId: tProdRevoke.result.taskId,
          expectedVersion: tProdRevokeVer,
          expectedPlanVersion: 1,
          changeSummary: '保留步骤框架但作废已授权审批',
          reuseStepKeys: ['s1'],
          invalidateAllPendingApprovals: true,
          idempotencyKey: `replan-revoke-active:${randomUUID()}`,
        });
        expect(replanRevokeRes.result.invalidatedApprovalIds).toContain(revokeApprRow.id);

        const revokedActiveRow = (
          await pool.query<{ status: string }>('SELECT status FROM opc.approval WHERE id = $1', [
            revokeApprRow.id,
          ])
        ).rows[0]!;
        expect(revokedActiveRow.status).toBe('REVOKED');

        // Now run fresh runtime tick: wait wakes s1 via action.approved, harness sees REVOKED/CANCELLED, skips dispatch!
        const rtRevoke2 = new OpcServerBackgroundRuntime({
          pool,
          bus: new CommandBus(pool),
          artifactStore,
          modelGateway: revokeGateway,
          mcpGateway,
          actionAdapter: revokeAdapter,
          options: { enabled: true, autoStart: false },
        });
        const rTick2 = await rtRevoke2.tick();
        expect(rTick2.errors).toEqual([]);
        expect(rTick2.wokenWaits).toBeGreaterThanOrEqual(1);
        expect(rTick2.executedSteps).toBe(1);
        expect(revokeModelCalls).toBe(2);
        expect(revokeDispatchedKeys).toEqual([]);

        const revokeStepAfter = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [co.companyId, revokeStepId],
          )
        ).rows[0]!;
        expect(revokeStepAfter.status).toBe('VERIFYING');

        const revokedAttempts = await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.dispatch_attempt WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, revokeIntentRow.id],
        );
        expect(Number(revokedAttempts.rows[0]!.c)).toBe(0);
        const revokedEffects = await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.external_effect WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, revokeIntentRow.id],
        );
        expect(Number(revokedEffects.rows[0]!.c)).toBe(0);

        // (f) Mandatory revisionId fail-closed guard, strict presence checks (newAcceptanceCriteria / dependsOnStepKeys),
        // criteria preservation + inferred step_dependency, receipt-backed HTTP replan idempotency, and tampered revisionId rejection
        const tHttpReplan = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-http-replan:${randomUUID()}`,
          title: 'HTTP Replan Idempotency Task',
          acceptanceCriteria: ['必须保留既有验收标准A', '必须保留既有验收标准B'],
          steps: [
            {
              stepKey: 's1',
              title: '初版基础去重步骤',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { arguments: { text: 'alpha\nalpha\nbeta' } },
            },
            {
              stepKey: 's2',
              title: '待替换初版分析步骤',
              executionTier: 'T1',
              dependsOnStepKeys: ['s1'],
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tHttpReplan.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-http-replan-ready:${randomUUID()}`,
        });

        // Complete & verify s1 -> s1 becomes SUCCEEDED, task is ACTIVE (version = 3)
        const httpS1Id = tHttpReplan.result.steps.find((s) => s.stepKey === 's1')!.stepId;
        const httpS1Claim = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: httpS1Id,
          idempotencyKey: `t-http-replan-s1-claim:${randomUUID()}`,
        });
        const httpS1Submit = await submitStepOutcome(bus, {
          kind: 'submit_result',
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          taskId: tHttpReplan.result.taskId,
          stepId: httpS1Id,
          runId: httpS1Claim.result.runId,
          leaseId: httpS1Claim.result.leaseId,
          fencingEpoch: httpS1Claim.result.fencingEpoch,
          idempotencyKey: `t-http-replan-s1-submit:${randomUUID()}`,
          output: {
            tier: 'T0',
            toolName: 'text.dedupe_lines',
            result: { lines: ['alpha', 'beta'] },
          },
        });
        if (httpS1Submit.result.kind !== 'submit_result') {
          throw new Error(`Expected submit_result outcome, got ${httpS1Submit.result.kind}`);
        }
        await verifyStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          stepId: httpS1Id,
          expectedResultId: httpS1Submit.result.stepResultId,
          verdict: 'PASS',
          evidenceRef: 'founder:s1-pass',
          idempotencyKey: `t-http-replan-s1-verify:${randomUUID()}`,
        });

        // Calling /replan WITHOUT revisionId MUST fail closed with 403/409 SEPARATION_OF_DUTIES_VIOLATION
        const missingRevReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: 3,
            expectedPlanVersion: 1,
            changeSummary: '未经协调者提案的直接变更',
            reuseStepKeys: ['s1'],
            cancelStepKeys: ['s2'],
            addSteps: [{ title: '新增汇总步骤', intensity: 'light' }],
            idempotencyKey: `missing-rev:${randomUUID()}`,
          },
        });
        expect([403, 409]).toContain(missingRevReplan.statusCode);
        expect((missingRevReplan.json() as { error?: { code?: string } }).error?.code).toBe(
          'SEPARATION_OF_DUTIES_VIOLATION',
        );

        // Open task thread & obtain a real persisted revisionId via POST /api/founder-desk/chat
        const openHttpReplanThreadRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            kind: 'task',
            taskId: tHttpReplan.result.taskId,
          },
        });
        expect(openHttpReplanThreadRes.statusCode).toBe(200);
        const httpReplanThreadId = (
          openHttpReplanThreadRes.json() as { thread: { threadId: string } }
        ).thread.threadId;

        const httpRevChat = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: httpReplanThreadId,
            messages: [{ role: 'user', content: 'TRIGGER_HTTP_REPLAN_REVISION' }],
          },
        });
        expect(httpRevChat.statusCode).toBe(200);
        const httpRevJson = httpRevChat.json() as {
          mode: string;
          planRevision?: {
            revisionId: string;
            baseTaskVersion: number;
            basePlanVersion: number;
            summary: string;
            newAcceptanceCriteria?: unknown;
            reuseStepKeys: string[];
            cancelStepKeys: string[];
            supersedeStepKeys: string[];
            willInvalidateApprovals?: boolean;
            addSteps: Array<Record<string, unknown>>;
          };
        };
        expect(httpRevJson.mode).toBe('plan_revision');
        const persistedHttpRev = httpRevJson.planRevision!;
        expect(typeof persistedHttpRev.revisionId).toBe('string');
        expect(persistedHttpRev.newAcceptanceCriteria).toBeUndefined();
        expect(persistedHttpRev.addSteps[0]?.['dependsOnStepKeys']).toBeUndefined();
        expect(persistedHttpRev.addSteps[0]?.['dependsOnStepIndexes']).toBeUndefined();

        // Tampered newAcceptanceCriteria: [] when stored revision omitted it -> 409 CONFLICT_CAS
        const tamperedEmptyAcReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: persistedHttpRev.baseTaskVersion,
            expectedPlanVersion: persistedHttpRev.basePlanVersion,
            revisionId: persistedHttpRev.revisionId,
            changeSummary: persistedHttpRev.summary,
            newAcceptanceCriteria: [],
            reuseStepKeys: persistedHttpRev.reuseStepKeys,
            cancelStepKeys: persistedHttpRev.cancelStepKeys,
            supersedeStepKeys: persistedHttpRev.supersedeStepKeys,
            addSteps: persistedHttpRev.addSteps,
            idempotencyKey: `tampered-empty-ac:${randomUUID()}`,
          },
        });
        expect(tamperedEmptyAcReplan.statusCode).toBe(409);
        expect((tamperedEmptyAcReplan.json() as { error?: { code?: string } }).error?.code).toBe(
          'CONFLICT_CAS',
        );

        // Tampered dependsOnStepKeys: [] on addSteps[0] when stored revision omitted it -> 409 CONFLICT_CAS
        const tamperedEmptyDepsReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: persistedHttpRev.baseTaskVersion,
            expectedPlanVersion: persistedHttpRev.basePlanVersion,
            revisionId: persistedHttpRev.revisionId,
            changeSummary: persistedHttpRev.summary,
            reuseStepKeys: persistedHttpRev.reuseStepKeys,
            cancelStepKeys: persistedHttpRev.cancelStepKeys,
            supersedeStepKeys: persistedHttpRev.supersedeStepKeys,
            addSteps: [
              {
                ...persistedHttpRev.addSteps[0]!,
                dependsOnStepKeys: [],
              },
            ],
            idempotencyKey: `tampered-empty-deps:${randomUUID()}`,
          },
        });
        expect(tamperedEmptyDepsReplan.statusCode).toBe(409);
        expect((tamperedEmptyDepsReplan.json() as { error?: { code?: string } }).error?.code).toBe(
          'CONFLICT_CAS',
        );

        // Exact matching revisionId payload with fixedReplanIdemKey -> 200, preserves existing criteria & infers dependency on s1
        const fixedReplanIdemKey = `http-replan-idem:${randomUUID()}`;
        const replanPayload = {
          expectedVersion: persistedHttpRev.baseTaskVersion,
          expectedPlanVersion: persistedHttpRev.basePlanVersion,
          revisionId: persistedHttpRev.revisionId,
          changeSummary: persistedHttpRev.summary,
          reuseStepKeys: persistedHttpRev.reuseStepKeys,
          cancelStepKeys: persistedHttpRev.cancelStepKeys,
          supersedeStepKeys: persistedHttpRev.supersedeStepKeys,
          addSteps: persistedHttpRev.addSteps,
          ...(persistedHttpRev.willInvalidateApprovals
            ? { invalidateAllPendingApprovals: true }
            : {}),
          idempotencyKey: fixedReplanIdemKey,
        };
        const firstReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: replanPayload,
        });
        expect(firstReplan.statusCode).toBe(200);
        const firstReplanBody = firstReplan.json() as {
          planVersion: number;
          status: string;
          addedStepKeys: string[];
        };
        expect(firstReplanBody).toMatchObject({
          planVersion: 2,
          status: 'ACTIVE',
        });
        expect(firstReplanBody.addedStepKeys).toHaveLength(1);

        // Assert existing acceptanceCriteria survived apply verbatim
        const taskAfterReplanRow = (
          await pool.query<{ acceptance_criteria: unknown }>(
            'SELECT acceptance_criteria FROM opc.task WHERE company_id = $1 AND id = $2',
            [co.companyId, tHttpReplan.result.taskId],
          )
        ).rows[0]!;
        expect(taskAfterReplanRow.acceptance_criteria).toEqual([
          '必须保留既有验收标准A',
          '必须保留既有验收标准B',
        ]);

        // Assert inferred dependency links the newly added step to reused SUCCEEDED upstream step s1
        const addedStepRow = (
          await pool.query<{ id: string }>(
            'SELECT id FROM opc.step WHERE company_id = $1 AND task_id = $2 AND step_key = $3',
            [co.companyId, tHttpReplan.result.taskId, firstReplanBody.addedStepKeys[0]!],
          )
        ).rows[0]!;
        const inferredDepRows = await pool.query<{ depends_on_step_id: string }>(
          'SELECT depends_on_step_id FROM opc.step_dependency WHERE company_id = $1 AND task_id = $2 AND step_id = $3',
          [co.companyId, tHttpReplan.result.taskId, addedStepRow.id],
        );
        expect(inferredDepRows.rows.map((r) => r.depends_on_step_id)).toContain(httpS1Id);

        // Delete ONLY the post-commit system note row BEFORE retry to prove replay relies on atomic opc.command_receipt digest
        // (preserving the persisted planRevision proposal message!)
        const deletedReplanNotes = await pool.query(
          `DELETE FROM opc.conversation_message cm
           USING opc.conversation_thread ct
           WHERE cm.company_id = $1
             AND ct.company_id = cm.company_id
             AND ct.id = cm.thread_id
             AND ct.task_id = $2
             AND cm.role = 'assistant'
             AND cm.mode = 'plan_revision'
             AND cm.meta_json ? 'replanRequestDigest'`,
          [co.companyId, tHttpReplan.result.taskId],
        );
        expect(deletedReplanNotes.rowCount).toBeGreaterThanOrEqual(1);

        const retryReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: replanPayload,
        });
        expect(retryReplan.statusCode).toBe(200);
        const retryReplanBody = retryReplan.json() as {
          planVersion: number;
          status: string;
          addedStepKeys: string[];
        };
        expect(retryReplanBody).toMatchObject({
          planVersion: 2,
          status: 'ACTIVE',
          addedStepKeys: firstReplanBody.addedStepKeys,
        });

        // Delete post-commit note again and retry with same revisionId + idempotencyKey + DIFFERENT changeSummary -> 409 CONFLICT_CAS (provenance check runs before receipt replay)
        await pool.query(
          `DELETE FROM opc.conversation_message cm
           USING opc.conversation_thread ct
           WHERE cm.company_id = $1
             AND ct.company_id = cm.company_id
             AND ct.id = cm.thread_id
             AND ct.task_id = $2
             AND cm.role = 'assistant'
             AND cm.mode = 'plan_revision'
             AND cm.meta_json ? 'replanRequestDigest'`,
          [co.companyId, tHttpReplan.result.taskId],
        );
        const conflictReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            ...replanPayload,
            changeSummary: '被修改的不同变更摘要',
          },
        });
        expect(conflictReplan.statusCode).toBe(409);
        expect((conflictReplan.json() as { error?: { code?: string } }).error?.code).toBe(
          'CONFLICT_CAS',
        );

        // Tampered revisionId check: persist a new plan_revision chat message, then verify idempotencyKey conflict (409 IDEMPOTENCY_CONFLICT) & altered payload fields (409 CONFLICT_CAS)
        const tamperRevChat = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: httpReplanThreadId,
            messages: [{ role: 'user', content: 'TRIGGER_PLAN_REVISION_FOR_TAMPER_CHECK' }],
          },
        });
        expect(tamperRevChat.statusCode).toBe(200);
        const tamperRevJson = tamperRevChat.json() as {
          mode: string;
          planRevision?: {
            revisionId: string;
            baseTaskVersion: number;
            basePlanVersion: number;
            summary: string;
            reuseStepKeys: string[];
            addSteps: Array<Record<string, unknown>>;
          };
        };
        expect(tamperRevJson.mode).toBe('plan_revision');
        const persistedRev = tamperRevJson.planRevision!;
        expect(typeof persistedRev.revisionId).toBe('string');

        const reusedIdemDifferentRev = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: persistedRev.baseTaskVersion,
            expectedPlanVersion: persistedRev.basePlanVersion,
            revisionId: persistedRev.revisionId,
            changeSummary: persistedRev.summary,
            reuseStepKeys: persistedRev.reuseStepKeys,
            addSteps: persistedRev.addSteps,
            idempotencyKey: fixedReplanIdemKey,
          },
        });
        expect(reusedIdemDifferentRev.statusCode).toBe(409);
        expect((reusedIdemDifferentRev.json() as { error?: { code?: string } }).error?.code).toBe(
          'IDEMPOTENCY_CONFLICT',
        );

        const tamperedSummaryReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: persistedRev.baseTaskVersion,
            expectedPlanVersion: persistedRev.basePlanVersion,
            revisionId: persistedRev.revisionId,
            changeSummary: '篡改后的变更摘要',
            reuseStepKeys: persistedRev.reuseStepKeys,
            addSteps: [{ title: '篡改后的非法步骤', intensity: 'deep' }],
            idempotencyKey: `tampered-rev-summary:${randomUUID()}`,
          },
        });
        expect(tamperedSummaryReplan.statusCode).toBe(409);
        expect((tamperedSummaryReplan.json() as { error?: { code?: string } }).error?.code).toBe(
          'CONFLICT_CAS',
        );

        const tamperedVersionReplan = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tHttpReplan.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: persistedRev.baseTaskVersion,
            expectedPlanVersion: persistedRev.basePlanVersion + 1,
            revisionId: persistedRev.revisionId,
            changeSummary: persistedRev.summary,
            reuseStepKeys: persistedRev.reuseStepKeys,
            addSteps: persistedRev.addSteps,
            idempotencyKey: `tampered-rev-planver:${randomUUID()}`,
          },
        });
        expect(tamperedVersionReplan.statusCode).toBe(409);
        expect((tamperedVersionReplan.json() as { error?: { code?: string } }).error?.code).toBe(
          'CONFLICT_CAS',
        );

        const pvHttpRows = await pool.query<{ version_num: number; status: string }>(
          'SELECT version_num, status FROM opc.plan_version WHERE company_id = $1 AND task_id = $2 ORDER BY version_num ASC',
          [co.companyId, tHttpReplan.result.taskId],
        );
        expect(pvHttpRows.rows.some((r) => r.version_num === 2 && r.status === 'ACTIVE')).toBe(true);
        expect(pvHttpRows.rows.every((r) => r.version_num <= 2)).toBe(true);

        // (d) Safe cancellation via POST /api/tasks/:id/transition (targetStatus: 'CANCELLED')
        // fences active leases & revokes pending approvals AND blocks markAttemptHandoff/commitAction
        const tSafeCancel = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-safe-cancel:${randomUUID()}`,
          title: 'Safe Transition Cancel Task',
          steps: [
            { stepKey: 's_pending', title: '待审批动作', executionTier: 'T1' },
            { stepKey: 's_handoff', title: '待投递动作', executionTier: 'T1' },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tSafeCancel.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-safe-cancel-ready:${randomUUID()}`,
        });

        const pendingStepId = tSafeCancel.result.steps.find((s) => s.stepKey === 's_pending')!.stepId;
        const handoffStepId = tSafeCancel.result.steps.find((s) => s.stepKey === 's_handoff')!.stepId;

        const claimPending = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: pendingStepId,
          idempotencyKey: `cancel-claim-pending:${randomUUID()}`,
        });
        const prepPending = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `cancel-prep-pending:${randomUUID()}`,
          taskId: tSafeCancel.result.taskId,
          stepId: pendingStepId,
          runId: claimPending.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `cancel-pending:${randomUUID()}`,
          params: { targetRef: 'https://hooks.example.test/cancel-pending' },
          requiresApproval: true,
        });

        const claimHandoff = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: handoffStepId,
          idempotencyKey: `cancel-claim-handoff:${randomUUID()}`,
        });
        const prepHandoff = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `cancel-prep-handoff:${randomUUID()}`,
          taskId: tSafeCancel.result.taskId,
          stepId: handoffStepId,
          runId: claimHandoff.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `cancel-handoff:${randomUUID()}`,
          params: { targetRef: 'https://hooks.example.test/cancel-handoff' },
          requiresApproval: true,
        });
        await approveAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          approvalId: prepHandoff.result.approvalId!,
          expectedParamsHash: prepHandoff.result.paramsHash,
          idempotencyKey: `cancel-approve-handoff:${randomUUID()}`,
        });
        const commitBeforeCancel = await commitAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `cancel-commit-handoff:${randomUUID()}`,
          actionIntentId: prepHandoff.result.actionIntentId,
          leaseId: claimHandoff.result.leaseId,
          fencingEpoch: claimHandoff.result.fencingEpoch,
          approvalId: prepHandoff.result.approvalId!,
        });

        const tSafeCancelCurrentVer = (
          await pool.query<{ version: string | number }>(
            'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
            [co.companyId, tSafeCancel.result.taskId],
          )
        ).rows[0]!.version;
        const transCancelRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${tSafeCancel.result.taskId}/transition`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            targetStatus: 'CANCELLED',
            expectedVersion: Number(tSafeCancelCurrentVer),
            reason: 'Safe cancellation via transition endpoint',
            idempotencyKey: `trans-cancel:${randomUUID()}`,
          },
        });
        expect(transCancelRes.statusCode).toBe(200);
        expect((transCancelRes.json() as { status: string }).status).toBe('CANCELLED');

        const cancelLeases = await pool.query<{ active: boolean }>(
          'SELECT active FROM opc.lease WHERE company_id = $1 AND task_id = $2',
          [co.companyId, tSafeCancel.result.taskId],
        );
        expect(cancelLeases.rows.length).toBeGreaterThanOrEqual(2);
        expect(cancelLeases.rows.every((r) => r.active === false)).toBe(true);

        const cancelledPendingAppr = (
          await pool.query<{ status: string }>('SELECT status FROM opc.approval WHERE id = $1', [
            prepPending.result.approvalId,
          ])
        ).rows[0]!;
        expect(cancelledPendingAppr.status).toBe('REVOKED');

        await expect(
          markAttemptHandoff(bus, {
            companyId: co.companyId,
            actorPrincipalId: workerSvc.result.principalId,
            idempotencyKey: `post-cancel-handoff:${randomUUID()}`,
            dispatchAttemptId: commitBeforeCancel.result.dispatchAttemptId,
            leaseId: claimHandoff.result.leaseId,
            fencingEpoch: claimHandoff.result.fencingEpoch,
          }),
        ).rejects.toThrow();

        await expect(
          commitAction(bus, {
            companyId: co.companyId,
            actorPrincipalId: workerSvc.result.principalId,
            idempotencyKey: `post-cancel-commit:${randomUUID()}`,
            actionIntentId: prepPending.result.actionIntentId,
            leaseId: claimPending.result.leaseId,
            fencingEpoch: claimPending.result.fencingEpoch,
            approvalId: prepPending.result.approvalId!,
          }),
        ).rejects.toThrow();

        // (h) Clarification authorization: answering clarification with another user's private unattached attachmentId fails with 403/404
        const otherThreadsRes = await app.inject({
          method: 'GET',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${otherHuman.result.apiToken!}` },
        });
        expect(otherThreadsRes.statusCode).toBe(200);
        const otherInboxId = (otherThreadsRes.json() as { inboxThread: { threadId: string } })
          .inboxThread.threadId;

        const otherUpload = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${otherHuman.result.apiToken!}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': encodeURIComponent('private-note.txt'),
            'x-opc-mime-type': 'text/plain',
            'x-opc-thread-id': otherInboxId,
          },
          payload: Buffer.from('Private unattached colleague note', 'utf8'),
        });
        expect(otherUpload.statusCode).toBe(201);
        const otherAttId = (otherUpload.json() as { attachment: { attachmentId: string } })
          .attachment.attachmentId;

        const tClarAuth = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `t-clar-auth:${randomUUID()}`,
          title: 'Clarification Auth Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 'clar_step', title: '等待澄清输入', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tClarAuth.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `t-clar-auth-ready:${randomUUID()}`,
        });

        const clarAuthTick = await runtime.tick();
        expect(clarAuthTick.errors).toEqual([]);
        const openClarRow = (
          await pool.query<{ id: string; status: string }>(
            'SELECT id, status FROM opc.clarification_request WHERE company_id = $1 AND task_id = $2',
            [co.companyId, tClarAuth.result.taskId],
          )
        ).rows[0]!;
        expect(openClarRow.status).toBe('OPEN');

        const unauthorizedClarAns = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/clarifications/${openClarRow.id}/answer`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            answerText: '尝试引用他人私有未绑定附件',
            attachmentIds: [otherAttId],
            idempotencyKey: `unauth-clar-att:${randomUUID()}`,
          },
        });
        expect([403, 404]).toContain(unauthorizedClarAns.statusCode);

        const clarAfterBadAns = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.clarification_request WHERE id = $1',
            [openClarRow.id],
          )
        ).rows[0]!;
        expect(clarAfterBadAns.status).toBe('OPEN');
      } finally {
        await app.close();
      }
    });
  }, 90_000);

  it('Batch 1 F-001: Kernel unified T0 tool registry rejects unregistered math.sum and enforces extraT0ToolValidators across createTask & replanTask', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const co = await bootstrapCompany(pool, {
        companyName: 'Unified T0 Registry Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 4, maxRequests: 4, maxQueued: 8, maxWaitMs: 10_000 },
        idempotencyKey: `boot-f001:${randomUUID()}`,
      });
      const proposerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f001-proposer:${randomUUID()}`,
        kind: 'service',
        name: 'F001 Replan Proposer',
        permissions: ['org.request.route'],
      });

      // 1. Direct kernel createTask with removed legacy tool math.sum (NO extraT0ToolValidators) -> VALIDATION_ERROR
      await expect(
        createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `f001-create-math:${randomUUID()}`,
          title: 'Unregistered math.sum createTask',
          steps: [
            {
              stepKey: 's_math',
              title: 'Compute sum',
              executionTier: 'T0',
              capabilityRef: 'math.sum',
              input: { numbers: [1, 2, 3] },
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      // 2. Direct kernel replanTask adding math.sum (NO extraT0ToolValidators) -> VALIDATION_ERROR
      const baseTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f001-base-task:${randomUUID()}`,
        title: 'Base T0 Task for Replan',
        steps: [
          {
            stepKey: 's1',
            title: 'Dedupe lines',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'line1\nline1\nline2' },
          },
        ],
      });

      await expect(
        replanTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          proposerPrincipalId: proposerSvc.result.principalId,
          taskId: baseTask.result.taskId,
          expectedVersion: baseTask.result.version,
          expectedPlanVersion: baseTask.result.planVersion,
          changeSummary: 'Try adding unregistered math.sum step',
          reuseStepKeys: ['s1'],
          addSteps: [
            {
              stepKey: 's_math_replan',
              title: 'Replan sum',
              executionTier: 'T0',
              capabilityRef: 'math.sum',
              input: { numbers: [1, 2, 3] },
            },
          ],
          idempotencyKey: `f001-replan-math:${randomUUID()}`,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      // 3. Custom T0 tool with extraT0ToolValidators: invalid args rejected, valid args succeed across createTask & replanTask
      const customValidators: T0ToolValidatorRegistry = new Map([
        [
          'custom.echo',
          (args, context) => {
            if (typeof args['message'] !== 'string' || args['message'].trim().length === 0) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `T0 step "${context.stepKey}" (${context.toolName}) requires non-empty string "message"`,
              );
            }
          },
        ],
      ]);

      await expect(
        createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `f001-create-custom-bad:${randomUUID()}`,
          title: 'Custom Echo Invalid Args',
          extraT0ToolValidators: customValidators,
          steps: [
            {
              stepKey: 's_echo_bad',
              title: 'Echo bad',
              executionTier: 'T0',
              capabilityRef: 'custom.echo',
              input: { wrong: 1 },
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      const customCreateOk = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f001-create-custom-ok:${randomUUID()}`,
        title: 'Custom Echo Valid Args',
        extraT0ToolValidators: customValidators,
        steps: [
          {
            stepKey: 's_echo_ok',
            title: 'Echo ok',
            executionTier: 'T0',
            capabilityRef: 'custom.echo',
            input: { message: 'hello' },
          },
        ],
      });
      expect(customCreateOk.result.steps[0]!.capabilityRef).toBe('custom.echo');

      await expect(
        replanTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          proposerPrincipalId: proposerSvc.result.principalId,
          taskId: baseTask.result.taskId,
          expectedVersion: baseTask.result.version,
          expectedPlanVersion: baseTask.result.planVersion,
          changeSummary: 'Invalid custom.echo args on replan',
          reuseStepKeys: ['s1'],
          extraT0ToolValidators: customValidators,
          addSteps: [
            {
              stepKey: 's_echo_replan_bad',
              title: 'Echo replan bad',
              executionTier: 'T0',
              capabilityRef: 'custom.echo',
              input: { wrong: 1 },
            },
          ],
          idempotencyKey: `f001-replan-custom-bad:${randomUUID()}`,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      const customReplanOk = await replanTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        proposerPrincipalId: proposerSvc.result.principalId,
        taskId: baseTask.result.taskId,
        expectedVersion: baseTask.result.version,
        expectedPlanVersion: baseTask.result.planVersion,
        changeSummary: 'Valid custom.echo args on replan',
        reuseStepKeys: ['s1'],
        extraT0ToolValidators: customValidators,
        addSteps: [
          {
            stepKey: 's_echo_replan_ok',
            title: 'Echo replan ok',
            executionTier: 'T0',
            capabilityRef: 'custom.echo',
            input: { message: 'hello' },
          },
        ],
        idempotencyKey: `f001-replan-custom-ok:${randomUUID()}`,
      });
      expect(customReplanOk.result.planVersion).toBe(2);
      expect(customReplanOk.result.addedStepKeys).toEqual(['s_echo_replan_ok']);
    });
  }, 60_000);

  it('Batch 2 F-008: Cognitive strategy exact model match enforces live requiredProfileCapabilities (json_mode & tool_calls) through OpcServerBackgroundRuntime.tick()', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `f008-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Cognitive Capability Match Co',
        founderName: 'Founder Gao',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-f008:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f008-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Cognitive Strategy Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
          'strategy.select',
        ],
        issueApiToken: true,
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f008-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'F008 Operating Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      const shaHex = (tag: string): string => createHash('sha256').update(tag).digest('hex');
      const expId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES ($1, $2, 'F008 Strategy Holdout', 'COMPLETED', $3, 'ds://holdout', $4, $5, $6)`,
        [
          co.companyId,
          expId,
          shaHex('f008-proto'),
          shaHex('f008-holdout'),
          shaHex('f008-rubric'),
          co.founderPrincipalId,
        ],
      );

      const insertActiveStrategy = async (domain: string): Promise<void> => {
        await pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 'T1', 'cog-preferred-model', NULL,
             $5::jsonb, $6::jsonb, $7::jsonb,
             'deterministic', 'none', 'us-east-1',
             9200, 8800, 'ACTIVE', $8, $9
           )`,
          [
            randomUUID(),
            co.companyId,
            `strat-${domain}`,
            domain,
            JSON.stringify({ topK: 4 }),
            JSON.stringify({
              allowedResidencies: ['us-east-1', 'local'],
              supportedModalities: ['text'],
              supportsStructuredOutput: true,
              supportsTools: true,
              supportsReasoningEffort: false,
              versionPinned: true,
            }),
            JSON.stringify({
              inferenceCostMicroUsd: '500',
              retrievalCostMicroUsd: '0',
              toolCostMicroUsd: '0',
              verificationCostMicroUsd: '0',
              reworkProbUpperBps: 0,
              reworkCostMicroUsd: '0',
              delayLossMicroUsd: '0',
              scarceQuotaOpportunityCostMicroUsd: '0',
              tailLatencyMs: 500,
            }),
            expId,
            co.founderPrincipalId,
          ],
        );
      };

      const mcpGateway = new ManagedMcpGateway();
      const makeObservableGateway = (
        models: ReadonlyArray<{
          readonly modelId: string;
          readonly supportsJsonMode: boolean;
          readonly supportsToolCalls: boolean;
        }>,
        invokedModels: string[],
      ): ModelGatewayPort => ({
        describe: () => ({
          providerId: 'mock-cog',
          modelId: models[0]!.modelId,
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        listModels: () =>
          models.map((m) => ({
            providerId: 'mock-cog',
            modelId: m.modelId,
            supportsStreaming: true,
            supportsToolCalls: m.supportsToolCalls,
            supportsJsonMode: m.supportsJsonMode,
            maxContextTokens: 128_000,
            maxOutputTokens: 4_096,
          })),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          invokedModels.push(req.model ?? '(unset)');
          const json = JSON.stringify({
            type: 'complete',
            summary: `Executed on ${req.model ?? 'default'}`,
            outputText: `Completed using ${req.model ?? 'default'}`,
          });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 80, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(100n) },
            usageReported: true,
          };
        },
      });

      const readDiagStrategy = async (stepId: string): Promise<Record<string, unknown>> =>
        (
          await pool.query<{ strategy_json: Record<string, unknown> }>(
            `SELECT strategy_json
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [co.companyId, stepId],
          )
        ).rows[0]!.strategy_json;

      // Case 1: Compatible exact match -> cognitive strategy overrides static winner ('cheap-static-model') with 'cog-preferred-model'
      await insertActiveStrategy('cog-cap-ok');
      const invokedCase1: string[] = [];
      const profilesCase1: ExecutionProfileCandidate[] = [
        {
          profileId: 'a-cheap-static',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'cheap-static-model',
          providerId: 'mock-cog',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 98,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
        {
          profileId: 'b-cog-preferred',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'cog-preferred-model',
          providerId: 'mock-cog',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 80,
          expectedLatencyMs: 500,
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
      ];
      const rtCase1 = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: makeObservableGateway(
          [
            { modelId: 'cheap-static-model', supportsJsonMode: true, supportsToolCalls: true },
            { modelId: 'cog-preferred-model', supportsJsonMode: true, supportsToolCalls: true },
          ],
          invokedCase1,
        ),
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: profilesCase1 },
      });
      const tCase1 = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        businessScope: 'cog-cap-ok',
        idempotencyKey: `f008-t1:${randomUUID()}`,
        title: 'Cognitive Compatible Exact Match',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Run compatible strategy', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tCase1.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `f008-t1-ready:${randomUUID()}`,
      });
      const tickCase1 = await rtCase1.tick();
      expect(tickCase1.errors).toEqual([]);
      expect(tickCase1.executedSteps).toBe(1);
      expect(invokedCase1).toEqual(['cog-preferred-model']);
      const diagCase1 = await readDiagStrategy(tCase1.result.steps[0]!.stepId);
      expect(diagCase1['cognitiveApplied']).toBe(true);
      expect(diagCase1['executedModelId']).toBe('cog-preferred-model');

      // Case 2: Incompatible exact match (missing json_mode) -> falls back to 'fallback-capable-model'
      await insertActiveStrategy('cog-cap-no-json');
      const invokedCase2: string[] = [];
      const profilesCase2: ExecutionProfileCandidate[] = [
        {
          profileId: 'a-cog-no-json',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'cog-preferred-model',
          providerId: 'mock-cog',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming'],
          maxSensitivity: 'confidential',
          qualityScore: 99,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
        {
          profileId: 'b-fallback-capable',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'fallback-capable-model',
          providerId: 'mock-cog',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 400,
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
      ];
      const rtCase2 = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: makeObservableGateway(
          [
            { modelId: 'cog-preferred-model', supportsJsonMode: false, supportsToolCalls: false },
            { modelId: 'fallback-capable-model', supportsJsonMode: true, supportsToolCalls: true },
          ],
          invokedCase2,
        ),
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: profilesCase2 },
      });
      const tCase2 = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        businessScope: 'cog-cap-no-json',
        idempotencyKey: `f008-t2:${randomUUID()}`,
        title: 'Cognitive Missing json_mode Match',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Run no-json fallback', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tCase2.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `f008-t2-ready:${randomUUID()}`,
      });
      const tickCase2 = await rtCase2.tick();
      expect(tickCase2.errors).toEqual([]);
      expect(tickCase2.executedSteps).toBe(1);
      expect(invokedCase2).toEqual(['fallback-capable-model']);
      const diagCase2 = await readDiagStrategy(tCase2.result.steps[0]!.stepId);
      expect(diagCase2['cognitiveApplied']).toBe(false);
      expect(diagCase2['fallbackReason']).toBe('cognitive_profile_incompatible_with_live_constraints');
      expect(diagCase2['executedModelId']).toBe('fallback-capable-model');

      // Case 3: Incompatible exact match (missing tool_calls when step requires live MCP tools) -> falls back to 'fallback-tools-model'
      await insertActiveStrategy('cog-cap-no-tools');
      const invokedCase3: string[] = [];
      const profilesCase3: ExecutionProfileCandidate[] = [
        {
          profileId: 'a-cog-no-tools',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'cog-preferred-model',
          providerId: 'mock-cog',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode'],
          maxSensitivity: 'confidential',
          qualityScore: 99,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
        {
          profileId: 'b-fallback-tools',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'fallback-tools-model',
          providerId: 'mock-cog',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 400,
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
      ];
      const rtCase3 = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: makeObservableGateway(
          [
            { modelId: 'cog-preferred-model', supportsJsonMode: true, supportsToolCalls: false },
            { modelId: 'fallback-tools-model', supportsJsonMode: true, supportsToolCalls: true },
          ],
          invokedCase3,
        ),
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: profilesCase3 },
      });
      const tCase3 = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        businessScope: 'cog-cap-no-tools',
        idempotencyKey: `f008-t3:${randomUUID()}`,
        title: 'Cognitive Missing tool_calls Match',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Run tool-requiring step',
            executionTier: 'T1',
            requiredCapabilities: ['materials.list_and_read'],
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tCase3.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `f008-t3-ready:${randomUUID()}`,
      });
      const tickCase3 = await rtCase3.tick();
      expect(tickCase3.errors).toEqual([]);
      expect(tickCase3.executedSteps).toBe(1);
      expect(invokedCase3).toEqual(['fallback-tools-model']);
      const diagCase3 = await readDiagStrategy(tCase3.result.steps[0]!.stepId);
      expect(diagCase3['cognitiveApplied']).toBe(false);
      expect(diagCase3['fallbackReason']).toBe('cognitive_profile_incompatible_with_live_constraints');
      expect(diagCase3['executedModelId']).toBe('fallback-tools-model');
    });
  }, 90_000);

  it('Session 2 CrossVerify Regressions (Coordinator Principal & Legacy NULL Author, Preserved Empty dependsOnStepKeys, HR Ungranted Role 400 + capabilityBlockers, Raw materials.list_and_read Rejection, Approval Namespace/Credential/Long-Prefix Preview)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-reg-http-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Session 2 HTTP Regressions Co',
        founderName: 'Founder Tang',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 12, maxRequests: 12, maxQueued: 24, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-http:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-http-worker:${randomUUID()}`,
        kind: 'service',
        name: 'T0 Auxiliary Worker Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
          'agent.lifecycle.manage',
        ],
        issueApiToken: true,
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-http-second-human:${randomUUID()}`,
        kind: 'human',
        name: 'HR Approver Human',
        permissions: ['view.query', 'agent.lifecycle.manage', 'step.claim', 'step.result.submit'],
        issueApiToken: true,
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-http-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Session 2 HTTP Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      // Bind an ACTIVE HR agent for role 'ungranted.specialist' WITHOUT 'org.request.route' grant (Batch 2 F-005)
      const specOrg = await createOrganization(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-spec-org:${randomUUID()}`,
        parentOrgId: co.rootOrgId,
        name: '缺权专家测试部',
        mandate: '验证缺少运行时授权的 HR 角色被阻断',
      });
      const specBp = await proposeBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-spec-bp:${randomUUID()}`,
        blueprintKey: 'ungranted-specialist-bp',
        homeOrgId: specOrg.result.id,
        roleRef: 'ungranted.specialist',
        missionRef: '缺少 org.request.route 权限的专岗角色',
        gapRationale: '用于回归验证 HR 运行时授权门禁',
        costComparison: 'N/A',
        requestedGrants: ['step.claim', 'step.result.submit', 'view.query'],
        allowedOperations: ['*'],
        touchedDomains: ['research'],
      });
      await reviewBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-spec-bp-rev:${randomUUID()}`,
        blueprintId: specBp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: specBp.result.stateVersion,
      });
      const specManifest = await compileManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-spec-man:${randomUUID()}`,
        blueprintId: specBp.result.blueprintId,
        authorizedGrants: ['step.claim', 'step.result.submit', 'view.query'],
        trialBudgetCapMicroUsd: microUsd(2_000_000n),
      });
      await evaluateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-spec-eval:${randomUUID()}`,
        manifestId: specManifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: specManifest.result.stateVersion,
        rubricRef: 'eval:ungranted-specialist-pass',
      });
      const specTrial = await startManifestTrial(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-spec-trial:${randomUUID()}`,
        manifestId: specManifest.result.manifestId,
        agentName: '缺少路由权限专岗 Agent',
        parentEnvelopeId: env.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(2_000_000n),
      });
      const specTrialVersion = (
        await pool.query<{ state_version: number }>(
          'SELECT state_version FROM opc.agent_manifest_version WHERE id = $1',
          [specManifest.result.manifestId],
        )
      ).rows[0]!.state_version;
      await activateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `s2-spec-act:${randomUUID()}`,
        manifestId: specManifest.result.manifestId,
        expectedStateVersion: Number(specTrialVersion),
        agentPrincipalId: specTrial.result.agentPrincipalId,
      });

      const ungrantedCheck = await pool.query<{ permission: string }>(
        `SELECT permission
         FROM opc.grant_record
         WHERE company_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
        [co.companyId, specTrial.result.agentPrincipalId],
      );
      expect(ungrantedCheck.rows.map((r) => r.permission)).not.toContain('org.request.route');

      const deskGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-s2-desk',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          const lastUserText =
            [...req.messages]
              .reverse()
              .find((m) => m.role === 'user')?.content ?? '';
          let json: string;
          if (lastUserText.includes('TRIGGER_INDEPENDENT_ADD_STEP_REVISION')) {
            json = JSON.stringify({
              mode: 'plan_revision',
              reply: '已生成独立追加步骤草案（显式无上游依赖）。',
              planRevision: {
                summary: '追加独立步骤（dependsOnStepKeys 为空数组）',
                impactSummary: '保留 s1 并追加一个不依赖 s1 的独立步骤。',
                reuseStepKeys: ['s1'],
                cancelStepKeys: [],
                supersedeStepKeys: [],
                addedDimensions: [],
                addSteps: [
                  {
                    title: '独立追加步骤',
                    intensity: 'light',
                    dependsOnStepKeys: [],
                  },
                ],
              },
            });
          } else if (lastUserText.includes('TRIGGER_UNGRANTED_SPECIALIST_PROPOSAL')) {
            json = JSON.stringify({
              mode: 'proposal',
              reply: '已生成指派给 ungranted.specialist 的方案草案。',
              taskProposal: {
                title: '缺权专岗执行测试任务',
                goal: '测试派发时拦截缺少运行时权限的 HR 角色',
                acceptanceCriteria: ['必须拦截缺权角色'],
                orgName: null,
                intensity: 'standard',
                steps: [
                  {
                    title: '缺权专岗执行步骤',
                    intensity: 'standard',
                    requiredRoleRef: 'ungranted.specialist',
                  },
                ],
              },
              capabilityBlockers: [],
            });
          } else {
            json = JSON.stringify({ mode: 'qa', reply: 'OK' });
          }
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 100, outputTokens: 50, costMicroUsd: nonNegativeMicroUsd(50n) },
            usageReported: true,
          };
        },
      };

      const mcpGateway = new ManagedMcpGateway();
      const app = createOpcServer({ pool, bus, artifactStore, modelGateway: deskGateway, mcpGateway });

      try {
        // 1 & 2. Batch 1 F-003 (Coordinator Principal & Legacy NULL Author) + Batch 1 F-004 / Batch 2 F-003 / Batch 3 F-001 (Explicit empty dependsOnStepKeys: [])
        const tRev = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-trev:${randomUUID()}`,
          title: 'Coordinator & Empty Deps Regression Task',
          steps: [
            {
              stepKey: 's1',
              title: '确定性来源分析',
              executionTier: 'T0',
              capabilityRef: 'text.analyze_sources',
              input: {
                arguments: {
                  sources: [{ id: 'doc1', title: 'Doc 1', text: '成本：¥100/月' }],
                  dimensions: ['成本'],
                },
              },
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tRev.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-trev-ready:${randomUUID()}`,
        });
        const s1Id = tRev.result.steps[0]!.stepId;
        const s1Claim = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: s1Id,
          idempotencyKey: `s2-trev-s1-claim:${randomUUID()}`,
        });
        const s1Submit = await submitStepOutcome(bus, {
          kind: 'submit_result',
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          taskId: tRev.result.taskId,
          stepId: s1Id,
          runId: s1Claim.result.runId,
          leaseId: s1Claim.result.leaseId,
          fencingEpoch: s1Claim.result.fencingEpoch,
          idempotencyKey: `s2-trev-s1-submit:${randomUUID()}`,
          output: {
            tier: 'T0',
            toolName: 'text.analyze_sources',
            result: { summary: 'done' },
          },
        });
        if (s1Submit.result.kind !== 'submit_result') {
          throw new Error(`Expected submit_result, got ${s1Submit.result.kind}`);
        }
        await verifyStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          stepId: s1Id,
          expectedResultId: s1Submit.result.stepResultId,
          verdict: 'PASS',
          evidenceRef: 'founder:s1-pass',
          idempotencyKey: `s2-trev-s1-verify:${randomUUID()}`,
        });

        const openRevThreadRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: { kind: 'task', taskId: tRev.result.taskId },
        });
        expect(openRevThreadRes.statusCode).toBe(200);
        const revThreadId = (openRevThreadRes.json() as { thread: { threadId: string } }).thread
          .threadId;

        const revChatRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: revThreadId,
            messages: [{ role: 'user', content: 'TRIGGER_INDEPENDENT_ADD_STEP_REVISION' }],
          },
        });
        expect(revChatRes.statusCode).toBe(200);
        const revChatJson = revChatRes.json() as {
          mode: string;
          assistantMessageId: string;
          planRevision: {
            revisionId: string;
            baseTaskVersion: number;
            basePlanVersion: number;
            proposerPrincipalId?: string;
            summary: string;
            reuseStepKeys: string[];
            cancelStepKeys: string[];
            supersedeStepKeys: string[];
            addSteps: Array<Record<string, unknown>>;
          };
        };
        expect(revChatJson.mode).toBe('plan_revision');

        // Verify persisted conversation_message author_principal_id & Founder Desk Coordinator service principal
        const persistedRevMsg = (
          await pool.query<{
            author_principal_id: string | null;
            meta_json: { planRevision?: { proposerPrincipalId?: string; addSteps?: Array<Record<string, unknown>> } };
          }>(
            `SELECT author_principal_id, meta_json
             FROM opc.conversation_message
             WHERE company_id = $1 AND id = $2`,
            [co.companyId, revChatJson.assistantMessageId],
          )
        ).rows[0]!;
        expect(persistedRevMsg.author_principal_id).not.toBeNull();
        expect(persistedRevMsg.author_principal_id).toBe(
          persistedRevMsg.meta_json.planRevision?.proposerPrincipalId,
        );

        const coordinatorRow = (
          await pool.query<{ id: string; kind: string; name: string }>(
            `SELECT id, kind, name
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [co.companyId, persistedRevMsg.author_principal_id],
          )
        ).rows[0]!;
        expect(coordinatorRow.kind).toBe('service');
        expect(coordinatorRow.name).toBe('Founder Desk Coordinator');
        expect(coordinatorRow.id).not.toBe(co.t0WorkerPrincipalId);
        expect(coordinatorRow.id).not.toBe(workerSvc.result.principalId);

        // Verify explicit empty dependsOnStepKeys: [] is strictly preserved in response AND persisted meta_json
        expect(Object.hasOwn(revChatJson.planRevision.addSteps[0]!, 'dependsOnStepKeys')).toBe(
          true,
        );
        expect(revChatJson.planRevision.addSteps[0]!['dependsOnStepKeys']).toEqual([]);
        const persistedAddStep = persistedRevMsg.meta_json.planRevision?.addSteps?.[0];
        expect(persistedAddStep).toBeDefined();
        expect(Object.hasOwn(persistedAddStep!, 'dependsOnStepKeys')).toBe(true);
        expect(persistedAddStep!['dependsOnStepKeys']).toEqual([]);

        // Synthetic legacy plan_revision row with author_principal_id = NULL & stamped proposerPrincipalId -> 403 SEPARATION_OF_DUTIES_VIOLATION
        const legacyRevId = randomUUID();
        const maxSeqRes = (
          await pool.query<{ next_seq: string | number }>(
            `SELECT COALESCE(MAX(seq_no), 0) + 1 AS next_seq
             FROM opc.conversation_message
             WHERE company_id = $1 AND thread_id = $2`,
            [co.companyId, revThreadId],
          )
        ).rows[0]!;
        await pool.query(
          `INSERT INTO opc.conversation_message (
             company_id, id, thread_id, seq_no, role, author_principal_id, content,
             mode, request_id, request_digest, turn_state, meta_json
           ) VALUES (
             $1, $2, $3, $4, 'assistant', NULL, 'Legacy plan revision without author',
             'plan_revision', NULL, NULL, 'COMPLETED', $5::jsonb
           )`,
          [
            co.companyId,
            randomUUID(),
            revThreadId,
            Number(maxSeqRes.next_seq),
            JSON.stringify({
              planRevision: {
                revisionId: legacyRevId,
                targetTaskId: tRev.result.taskId,
                baseTaskVersion: revChatJson.planRevision.baseTaskVersion,
                basePlanVersion: revChatJson.planRevision.basePlanVersion,
                proposerPrincipalId: co.t0WorkerPrincipalId,
                summary: 'Legacy null-author revision',
                impactSummary: 'Should fail closed',
                reuseStepKeys: ['s1'],
                cancelStepKeys: [],
                supersedeStepKeys: [],
                addSteps: [{ title: 'Legacy step', intensity: 'light' }],
                willInvalidateApprovals: false,
              },
            }),
          ],
        );
        const legacyReplanRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tRev.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: revChatJson.planRevision.baseTaskVersion,
            expectedPlanVersion: revChatJson.planRevision.basePlanVersion,
            revisionId: legacyRevId,
            changeSummary: 'Legacy null-author revision',
            reuseStepKeys: ['s1'],
            cancelStepKeys: [],
            supersedeStepKeys: [],
            addSteps: [{ title: 'Legacy step', intensity: 'light' }],
            idempotencyKey: `legacy-replan:${randomUUID()}`,
          },
        });
        expect(legacyReplanRes.statusCode).toBe(403);
        expect((legacyReplanRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'SEPARATION_OF_DUTIES_VIOLATION',
        );

        // Confirm valid revision with dependsOnStepKeys: [] -> 200 and ZERO step_dependency rows
        const validReplanRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tRev.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: revChatJson.planRevision.baseTaskVersion,
            expectedPlanVersion: revChatJson.planRevision.basePlanVersion,
            revisionId: revChatJson.planRevision.revisionId,
            changeSummary: revChatJson.planRevision.summary,
            reuseStepKeys: revChatJson.planRevision.reuseStepKeys,
            cancelStepKeys: revChatJson.planRevision.cancelStepKeys,
            supersedeStepKeys: revChatJson.planRevision.supersedeStepKeys,
            addSteps: revChatJson.planRevision.addSteps,
            idempotencyKey: `valid-empty-deps-replan:${randomUUID()}`,
          },
        });
        expect(validReplanRes.statusCode).toBe(200);
        const validReplanBody = validReplanRes.json() as { addedStepKeys: string[] };
        expect(validReplanBody.addedStepKeys).toHaveLength(1);
        const addedStepRow = (
          await pool.query<{ id: string }>(
            `SELECT id FROM opc.step WHERE company_id = $1 AND task_id = $2 AND step_key = $3`,
            [co.companyId, tRev.result.taskId, validReplanBody.addedStepKeys[0]!],
          )
        ).rows[0]!;
        const addedDepsRes = await pool.query<{ depends_on_step_id: string }>(
          `SELECT depends_on_step_id
           FROM opc.step_dependency
           WHERE company_id = $1 AND task_id = $2 AND step_id = $3`,
          [co.companyId, tRev.result.taskId, addedStepRow.id],
        );
        expect(addedDepsRes.rows).toHaveLength(0);

        // 10. Batch 2 F-005: Dispatch rejects HR role missing runtime execution grants (org.request.route) with HTTP 400 + capabilityBlockers
        const threadsRes = await app.inject({
          method: 'GET',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(threadsRes.statusCode).toBe(200);
        const inboxId = (threadsRes.json() as { inboxThread: { threadId: string } }).inboxThread
          .threadId;

        const ungrantedChatRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: inboxId,
            messages: [{ role: 'user', content: 'TRIGGER_UNGRANTED_SPECIALIST_PROPOSAL' }],
          },
        });
        expect(ungrantedChatRes.statusCode).toBe(200);
        const ungrantedChatJson = ungrantedChatRes.json() as {
          mode: string;
          assistantMessageId: string;
          proposalId: string;
          canDispatch?: boolean;
          publicProposal: Record<string, unknown> & { canDispatch?: boolean };
          capabilityBlockers?: Array<{ capability: string; reason: string; alternative: string }>;
        };
        expect(ungrantedChatJson.mode).toBe('proposal');
        expect(ungrantedChatJson.canDispatch ?? ungrantedChatJson.publicProposal.canDispatch).toBe(
          false,
        );
        expect(JSON.stringify(ungrantedChatJson.capabilityBlockers ?? [])).toContain(
          'ungranted.specialist',
        );

        const ungrantedDispatchRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/threads/${inboxId}/dispatch-proposal`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            sourceMessageId: ungrantedChatJson.assistantMessageId,
            proposalId: ungrantedChatJson.proposalId,
            draft: ungrantedChatJson.publicProposal,
          },
        });
        expect(ungrantedDispatchRes.statusCode).toBe(400);
        const ungrantedErrJson = ungrantedDispatchRes.json() as {
          error?: { code?: string; details?: { capabilityBlockers?: unknown } };
        };
        expect(ungrantedErrJson.error?.code).toBe('VALIDATION_ERROR');
        expect(JSON.stringify(ungrantedErrJson.error?.details?.capabilityBlockers ?? [])).toContain(
          'ungranted.specialist',
        );

        // 12. Batch 3 F-002: Raw POST /api/tasks & kernel createTask reject materials.list_and_read with unbound attachmentIds
        const rawMaterialsRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            title: 'Raw HTTP Reject materials.list_and_read attachmentIds',
            idempotencyKey: `raw-mat-http:${randomUUID()}`,
            steps: [
              {
                stepKey: 's1',
                title: 'Read unbound materials',
                executionTier: 'T0',
                capabilityRef: 'materials.list_and_read',
                input: { attachmentIds: [randomUUID()] },
              },
            ],
          },
        });
        expect(rawMaterialsRes.statusCode).toBe(400);
        expect((rawMaterialsRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'VALIDATION_ERROR',
        );

        await expect(
          createTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `raw-mat-kernel:${randomUUID()}`,
            title: 'Raw Kernel Reject materials.list_and_read attachmentIds',
            allowAttachmentBackedT0: false,
            steps: [
              {
                stepKey: 's1',
                title: 'Read unbound materials',
                executionTier: 'T0',
                capabilityRef: 'materials.list_and_read',
                input: { attachmentIds: [randomUUID()] },
              },
            ],
          }),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

        // 13. Batch 3 F-003, F-004, F-005: Approval namespace precedence, credential sanitization & long same-prefix payment recipient conflict
        const tPreview = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-tpreview:${randomUUID()}`,
          title: 'Approval Preview Precedence & Sanitization Task',
          steps: [{ stepKey: 's1', title: '准备待审批动作', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tPreview.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-tpreview-ready:${randomUUID()}`,
        });
        const previewClaim = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: tPreview.result.steps[0]!.stepId,
          idempotencyKey: `s2-tpreview-claim:${randomUUID()}`,
        });

        const emailInvoicePrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-prep-email-inv:${randomUUID()}`,
          taskId: tPreview.result.taskId,
          stepId: tPreview.result.steps[0]!.stepId,
          runId: previewClaim.result.runId,
          capabilityRef: 'email.send_invoice',
          businessKey: `email-inv:${randomUUID()}`,
          params: {
            recipient: 'acct@example.com',
            subject: 'Invoice #2026',
            body: 'Please review',
          },
          requiresApproval: true,
        });

        const webhookSecretPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-prep-webhook:${randomUUID()}`,
          taskId: tPreview.result.taskId,
          stepId: tPreview.result.steps[0]!.stepId,
          runId: previewClaim.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `webhook-sec:${randomUUID()}`,
          params: {
            targetRef:
              'https://alice:TOP_SECRET_PASS@hooks.example.invalid/notify?api_key=LEAK_KEY_888',
            headers: { authorization: 'Bearer NESTED_BEARER_777' },
            payload: { ok: true },
          },
          requiresApproval: true,
        });

        const longPrefix = 'A'.repeat(250);
        const longConflictPayPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-prep-long-pay:${randomUUID()}`,
          taskId: tPreview.result.taskId,
          stepId: tPreview.result.steps[0]!.stepId,
          runId: previewClaim.result.runId,
          capabilityRef: 'payment.transfer',
          businessKey: `long-pay:${randomUUID()}`,
          params: {
            amount: '12.50',
            currency: 'USD',
            recipient: `${longPrefix}-ALPHA`,
            payee: `${longPrefix}-BETA`,
          },
          requiresApproval: true,
        });

        const approvalsRes = await app.inject({
          method: 'GET',
          url: '/api/approvals',
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(approvalsRes.statusCode).toBe(200);
        const approvalsBody = approvalsRes.json() as {
          approvals: Array<{
            approvalId: string;
            businessSummary?: string;
            businessPreview?: {
              kind: string;
              incomplete?: boolean;
              missingTerms?: string[];
            } | null;
          }>;
        };

        const rawApprovalsText = JSON.stringify(approvalsBody);
        expect(rawApprovalsText).not.toContain('TOP_SECRET_PASS');
        expect(rawApprovalsText).not.toContain('LEAK_KEY_888');
        expect(rawApprovalsText).not.toContain('NESTED_BEARER_777');

        const emailInvAppr = approvalsBody.approvals.find(
          (a) => a.approvalId === emailInvoicePrep.result.approvalId,
        )!;
        expect(emailInvAppr).toBeDefined();
        expect(emailInvAppr.businessPreview?.kind).toBe('email');
        expect(emailInvAppr.businessSummary).toContain('邮件');

        const webhookAppr = approvalsBody.approvals.find(
          (a) => a.approvalId === webhookSecretPrep.result.approvalId,
        )!;
        expect(webhookAppr).toBeDefined();
        expect(webhookAppr.businessPreview?.kind).toBe('generic');

        const longPayAppr = approvalsBody.approvals.find(
          (a) => a.approvalId === longConflictPayPrep.result.approvalId,
        )!;
        expect(longPayAppr).toBeDefined();
        expect(longPayAppr.businessPreview?.kind).toBe('payment');
        expect(longPayAppr.businessPreview?.incomplete).toBe(true);
        expect(
          longPayAppr.businessPreview?.missingTerms?.some((t) => t.includes('冲突')),
        ).toBe(true);
      } finally {
        await app.close();
      }
    });
  }, 120_000);

  it('Session 2 CrossVerify Regressions (Clarification Lease-Park Replay & Kernel Ownership/Attachment Direction, Replan Revoking PENDING Approval to READY_TO_RESUME, RequiresApproval=false Policy Enforcement)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-reg-rt-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Session 2 Runtime Regressions Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-rt:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-rt-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Runtime Worker Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
        ],
        issueApiToken: true,
      });
      const otherHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-rt-other-human:${randomUUID()}`,
        kind: 'human',
        name: 'Unauthorized Colleague',
        permissions: ['view.query', 'task.transition'],
        issueApiToken: true,
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-rt-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Session 2 Runtime Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      // 3. Batch 1 F-005: Clarification submission scoped receipt-only replay after parking lease
      const tClarReplay = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-tclar-replay:${randomUUID()}`,
        title: 'Clarification Receipt Replay Task',
        steps: [{ stepKey: 's1', title: 'Wait for clarification', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tClarReplay.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-tclar-replay-ready:${randomUUID()}`,
      });
      const clarClaim = await claimStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        stepId: tClarReplay.result.steps[0]!.stepId,
        idempotencyKey: `s2-tclar-claim:${randomUUID()}`,
      });

      const fixedClarKey = `clar-submit-fixed:${randomUUID()}`;
      const clarPayloadBase = {
        kind: 'request_clarification' as const,
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        taskId: tClarReplay.result.taskId,
        stepId: tClarReplay.result.steps[0]!.stepId,
        runId: clarClaim.result.runId,
        leaseId: clarClaim.result.leaseId,
        fencingEpoch: clarClaim.result.fencingEpoch,
        anchorId: clarClaim.result.anchorId,
        anchorSequence: clarClaim.result.anchorSequence,
        question: '请确认具体输出格式？',
        rationale: '确认输出格式以便继续执行',
        options: ['Markdown', 'CSV'],
        resumeHint: '回答后恢复执行',
      };

      const clarSubmit1 = await submitStepOutcome(bus, {
        ...clarPayloadBase,
        idempotencyKey: fixedClarKey,
      });
      expect(clarSubmit1.replayed).toBe(false);
      if (clarSubmit1.result.kind !== 'request_clarification') {
        throw new Error(`Expected request_clarification, got ${clarSubmit1.result.kind}`);
      }
      expect(clarSubmit1.result.stepStatus).toBe('WAITING');

      const parkedLeaseRow = (
        await pool.query<{ active: boolean }>(
          'SELECT active FROM opc.lease WHERE company_id = $1 AND id = $2',
          [co.companyId, clarClaim.result.leaseId],
        )
      ).rows[0]!;
      expect(parkedLeaseRow.active).toBe(false);

      const clarSubmitReplay = await submitStepOutcome(bus, {
        ...clarPayloadBase,
        idempotencyKey: fixedClarKey,
      });
      expect(clarSubmitReplay.replayed).toBe(true);
      if (clarSubmitReplay.result.kind !== 'request_clarification') {
        throw new Error(`Expected request_clarification, got ${clarSubmitReplay.result.kind}`);
      }
      expect(clarSubmitReplay.result.clarificationId).toBe(clarSubmit1.result.clarificationId);
      expect(clarSubmitReplay.result.waitId).toBe(clarSubmit1.result.waitId);

      await expect(
        submitStepOutcome(bus, {
          ...clarPayloadBase,
          idempotencyKey: `clar-submit-new-key:${randomUUID()}`,
        }),
      ).rejects.toMatchObject({ code: 'FENCING_EPOCH_STALE' });

      // 8. Batch 2 F-001: Kernel answerClarificationRequest ownership & attachment direction checks
      const founderInboxId = randomUUID();
      await pool.query(
        `INSERT INTO opc.conversation_thread (company_id, id, created_by_principal_id, kind, task_id, title)
         VALUES ($1, $2, $3, 'inbox', NULL, 'Founder Inbox Thread')`,
        [co.companyId, founderInboxId, co.founderPrincipalId],
      );
      await pool.query(
        `UPDATE opc.clarification_request
         SET thread_id = $3
         WHERE company_id = $1 AND id = $2`,
        [co.companyId, clarSubmit1.result.clarificationId, founderInboxId],
      );

      await expect(
        answerClarificationRequest(bus, {
          companyId: co.companyId,
          actorPrincipalId: otherHuman.result.principalId,
          idempotencyKey: `ans-clar-unauth:${randomUUID()}`,
          clarificationId: clarSubmit1.result.clarificationId,
          answerText: 'Other human hijack attempt',
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND_OR_FORBIDDEN' });

      const outputAttId = randomUUID();
      const dummyHash = createHash('sha256').update('output-artifact-payload').digest('hex');
      await pool.query(
        `INSERT INTO opc.media_attachment (
           company_id, id, uploaded_by_principal_id, task_id, direction,
           original_filename, safe_filename, media_kind, mime_type, byte_length, content_hash, storage_ref
         ) VALUES (
           $1, $2, $3, $4, 'output',
           'generated-output.txt', 'generated-output.txt', 'document', 'text/plain', 23, $5, $6
         )`,
        [
          co.companyId,
          outputAttId,
          co.founderPrincipalId,
          tClarReplay.result.taskId,
          dummyHash,
          `blobs/${dummyHash.slice(0, 2)}/${dummyHash}`,
        ],
      );

      await expect(
        answerClarificationRequest(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `ans-clar-out-att:${randomUUID()}`,
          clarificationId: clarSubmit1.result.clarificationId,
          answerText: 'Attempting to attach output media',
          answerAttachmentIds: [outputAttId],
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND_OR_FORBIDDEN' });

      const clarAfterRejectedAnswer = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.clarification_request WHERE company_id = $1 AND id = $2',
          [co.companyId, clarSubmit1.result.clarificationId],
        )
      ).rows[0]!;
      expect(clarAfterRejectedAnswer.status).toBe('OPEN');

      // 4. Batch 1 F-006: Replan revoking PENDING approval on retained step wakes to READY_TO_RESUME + CHECKPOINTED
      let pendingReplanModelCalls = 0;
      const pendingReplanGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-pending-replan',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          pendingReplanModelCalls += 1;
          const allText = req.messages.map((m) => m.content).join('\n');
          if (pendingReplanModelCalls === 2) {
            expect(allText).toContain('was NOT dispatched');
            expect(allText).toContain('REVOKED');
          }
          const json =
            pendingReplanModelCalls === 1
              ? JSON.stringify({
                  type: 'prepare_action',
                  capabilityRef: 'email.send',
                  businessKey: 'pending-revoke-mail-1',
                  params: {
                    recipient: 'partner@example.com',
                    subject: 'Draft',
                    body: 'Pending action',
                  },
                  requiresApproval: true,
                })
              : JSON.stringify({
                  type: 'complete',
                  summary: '观察到待审批已作废，未外发并安全完成步骤',
                  outputText: '已安全跳过被撤销的待审批动作。',
                });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 80, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(40n) },
            usageReported: true,
          };
        },
      };

      let pendingReplanAdapterCalls = 0;
      const pendingReplanAdapter: ExternalActionAdapterPort = {
        async dispatch(req) {
          pendingReplanAdapterCalls += 1;
          return {
            providerAccount: 'mock-smtp',
            receiptKey: `unexpected:${req.dispatchAttemptId}`,
          };
        },
      };

      const rtPendingReplan = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: pendingReplanGateway,
        mcpGateway,
        actionAdapter: pendingReplanAdapter,
        options: { enabled: true, autoStart: false },
      });

      const tPendingReplan = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-tpending-replan:${randomUUID()}`,
        title: 'Pending Approval Replan Wake Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: '准备外发动作', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tPendingReplan.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-tpending-replan-ready:${randomUUID()}`,
      });

      const pTick1 = await rtPendingReplan.tick();
      expect(pTick1.errors).toEqual([]);
      expect(pTick1.executedSteps).toBe(1);
      expect(pendingReplanAdapterCalls).toBe(0);

      const pendingStepId = tPendingReplan.result.steps[0]!.stepId;
      const pendingIntentRow = (
        await pool.query<{ id: string }>(
          'SELECT id FROM opc.action_intent WHERE company_id = $1 AND step_id = $2',
          [co.companyId, pendingStepId],
        )
      ).rows[0]!;
      const pendingApprBefore = (
        await pool.query<{ id: string; status: string }>(
          'SELECT id, status FROM opc.approval WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, pendingIntentRow.id],
        )
      ).rows[0]!;
      expect(pendingApprBefore.status).toBe('PENDING');

      const taskVerBeforeReplan = Number(
        (
          await pool.query<{ version: string | number }>(
            'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
            [co.companyId, tPendingReplan.result.taskId],
          )
        ).rows[0]!.version,
      );

      // Without approving, founder replans reusing s1 & invalidating all pending approvals
      const pendingReplanRes = await replanTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        proposerPrincipalId: workerSvc.result.principalId,
        taskId: tPendingReplan.result.taskId,
        expectedVersion: taskVerBeforeReplan,
        expectedPlanVersion: 1,
        changeSummary: '保留 s1 并作废 PENDING 审批',
        reuseStepKeys: ['s1'],
        invalidateAllPendingApprovals: true,
        idempotencyKey: `s2-replan-pending-revoke:${randomUUID()}`,
      });
      expect(pendingReplanRes.result.invalidatedApprovalIds).toContain(pendingApprBefore.id);

      const pendingApprAfter = (
        await pool.query<{ status: string }>('SELECT status FROM opc.approval WHERE id = $1', [
          pendingApprBefore.id,
        ])
      ).rows[0]!;
      expect(pendingApprAfter.status).toBe('REVOKED');

      const pendingWaitAfter = (
        await pool.query<{ state: string }>(
          `SELECT state
           FROM opc.wait_registration
           WHERE company_id = $1 AND step_id = $2 AND match_event_type = 'action.approved'`,
          [co.companyId, pendingStepId],
        )
      ).rows[0]!;
      expect(pendingWaitAfter.state).toBe('CONSUMED');

      const pendingStepAfterReplan = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, pendingStepId],
        )
      ).rows[0]!;
      expect(pendingStepAfterReplan.status).toBe('READY_TO_RESUME');

      const pendingRunAfterReplan = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.run WHERE company_id = $1 AND step_id = $2 ORDER BY attempt_no DESC LIMIT 1',
          [co.companyId, pendingStepId],
        )
      ).rows[0]!;
      expect(pendingRunAfterReplan.status).toBe('CHECKPOINTED');

      const cpCountRes = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.checkpoint WHERE company_id = $1 AND step_id = $2',
          [co.companyId, pendingStepId],
        )
      ).rows[0]!;
      expect(Number(cpCountRes.c)).toBeGreaterThanOrEqual(1);

      const pTick2 = await rtPendingReplan.tick();
      expect(pTick2.errors).toEqual([]);
      expect(pTick2.executedSteps).toBe(1);
      expect(pendingReplanModelCalls).toBe(2);
      expect(pendingReplanAdapterCalls).toBe(0);

      const pendingAttemptsAfter = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.dispatch_attempt WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, pendingIntentRow.id],
        )
      ).rows[0]!;
      expect(Number(pendingAttemptsAfter.c)).toBe(0);

      const pendingStepCompleted = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, pendingStepId],
        )
      ).rows[0]!;
      expect(pendingStepCompleted.status).toBe('VERIFYING');

      // 6. Batch 1 F-008: Model requiresApproval: false ignored without trusted policy
      let optOutAdapterCalls = 0;
      const optOutAdapter: ExternalActionAdapterPort = {
        async dispatch(req) {
          optOutAdapterCalls += 1;
          return {
            providerAccount: 'mock-smtp',
            receiptKey: `optout:${req.dispatchAttemptId}`,
          };
        },
      };
      const optOutGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-optout',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(_req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          const json = JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'email.send',
            businessKey: 'optout-1',
            params: { recipient: 'a@b.com', subject: 'x', body: 'y' },
            requiresApproval: false,
          });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 80, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(40n) },
            usageReported: true,
          };
        },
      };
      const rtOptOut = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: optOutGateway,
        mcpGateway,
        actionAdapter: optOutAdapter,
        options: { enabled: true, autoStart: false },
      });
      const tOptOut = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-toptout:${randomUUID()}`,
        title: 'Untrusted Model Approval Opt-Out Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: '尝试免审批外发', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tOptOut.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-toptout-ready:${randomUUID()}`,
      });
      const optOutTick = await rtOptOut.tick();
      expect(optOutTick.errors).toEqual([]);
      expect(optOutTick.executedSteps).toBe(1);
      expect(optOutAdapterCalls).toBe(0);

      const optOutStepRow = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, tOptOut.result.steps[0]!.stepId],
        )
      ).rows[0]!;
      expect(optOutStepRow.status).toBe('WAITING');
      const optOutApprRows = await pool.query<{ status: string }>(
        `SELECT a.status
         FROM opc.approval a
         JOIN opc.action_intent ai ON ai.company_id = a.company_id AND ai.id = a.action_intent_id
         WHERE a.company_id = $1 AND ai.step_id = $2`,
        [co.companyId, tOptOut.result.steps[0]!.stepId],
      );
      expect(optOutApprRows.rows).toHaveLength(1);
      expect(optOutApprRows.rows[0]!.status).toBe('PENDING');
    });
  }, 120_000);

  it('Session 2 CrossVerify Regressions (Batch 2 F-004: Selected Live Model Descriptor Consistency via listModels())', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-reg-listmodels-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Session 2 Live listModels Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-listmodels:${randomUUID()}`,
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-listmodels-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Session 2 Live listModels Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      // 9. Batch 2 F-004: Selected live model descriptor consistency via listModels()
      const capturedListModelRequests: ModelInvokeRequest[] = [];
      const multiModelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-multi',
          modelId: 'default-json',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        listModels: () => [
          {
            providerId: 'mock-multi',
            modelId: 'default-json',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: true,
            maxContextTokens: 128_000,
            maxOutputTokens: 4_096,
          },
          {
            providerId: 'mock-multi',
            modelId: 'no-json-live',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: false,
            maxContextTokens: 128_000,
            maxOutputTokens: 4_096,
          },
        ],
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          capturedListModelRequests.push(req);
          const json = JSON.stringify({
            type: 'complete',
            summary: `Invoked ${req.model ?? ''}`,
            outputText: 'listModels intersection enforced',
          });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 60, outputTokens: 30, costMicroUsd: nonNegativeMicroUsd(40n) },
            usageReported: true,
          };
        },
      };

      const multiModelProfiles: ExecutionProfileCandidate[] = [
        {
          profileId: 'cheap-lying-no-json',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'no-json-live',
          providerId: 'mock-multi',
          dataRegions: ['local', 'us-east-1'],
          capabilities: ['streaming', 'json_mode'],
          maxSensitivity: 'confidential',
          qualityScore: 95,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(100n),
        },
        {
          profileId: 'capable-default-json',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'default-json',
          providerId: 'mock-multi',
          dataRegions: ['local', 'us-east-1'],
          capabilities: ['streaming', 'json_mode'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 300,
          expectedModelCostMicroUsd: microUsd(500n),
        },
      ];

      const rtMultiModel = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: multiModelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: multiModelProfiles },
      });
      const tMultiModel = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-tmultimodel:${randomUUID()}`,
        title: 'Live listModels Descriptor Consistency Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Select live JSON-capable model', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tMultiModel.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-tmultimodel-ready:${randomUUID()}`,
      });
      const multiTick = await rtMultiModel.tick();
      expect(multiTick.errors).toEqual([]);
      expect(multiTick.executedSteps).toBe(1);
      expect(capturedListModelRequests).toHaveLength(1);
      expect(capturedListModelRequests[0]!.model).toBe('default-json');
      expect(capturedListModelRequests[0]!.responseFormat?.type).toBe('json_object');
    });
  }, 120_000);

  it('Session 2 CrossVerify Regressions (Batch 1 F-007: Production Entrypoint createProductionServerDepsFromEnv + createOpcServer Wires Optional actionAdapter & Blocks Unconfigured Outbound Dispatch)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactDir = join(tempRoot, `s2-prod-artifacts-${randomUUID()}`);

      const sseServer = await startLoopbackSseServer((callIndex) => {
        if (callIndex === 1) {
          return JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'email.send',
            businessKey: 'prod-wired-mail-1',
            params: { recipient: 'ops@example.com', subject: 'Prod OK', body: 'Wired' },
            requiresApproval: true,
          });
        }
        if (callIndex === 2) {
          return JSON.stringify({
            type: 'complete',
            summary: '生产适配器派发完成',
            outputText: 'prodAdapter dispatched once cleanly.',
          });
        }
        if (callIndex === 3) {
          return JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'email.send',
            businessKey: 'prod-unconfigured-mail-1',
            params: { recipient: 'ops@example.com', subject: 'Blocked', body: 'No adapter' },
            requiresApproval: true,
          });
        }
        return JSON.stringify({
          type: 'complete',
          summary: 'Should not complete without actionAdapter',
          outputText: 'unexpected completion',
        });
      });

      const baseEnv: Record<string, string> = {
        OPC_DISABLE_DOCKER: '1',
        OPC_ARTIFACT_DIR: artifactDir,
        OPC_MODEL_BASE_URL: sseServer.baseUrl,
        OPC_MODEL_API_KEY: 'loopback-prod-key',
        OPC_MODEL_DEFAULT: 'gpt-4o-mini-loopback',
        OPC_MODEL_PROVIDER_ID: 'http-openai',
      };

      const co = await bootstrapCompany(pool, {
        companyName: 'Prod Entrypoint ActionAdapter Co',
        founderName: 'Founder Sun',
        capMicroUsd: microUsd(100_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-prod:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-prod-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Prod Worker Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
        ],
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-prod-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Prod Action Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'http-openai', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `http-openai:${co.companyId}`],
      );

      let prodAdapterCalls = 0;
      const prodAdapter: ExternalActionAdapterPort = {
        async dispatch(req) {
          prodAdapterCalls += 1;
          return {
            providerAccount: 'prod-smtp',
            receiptKey: `prod-rcpt:${req.dispatchAttemptId}`,
            evidence: { ok: true },
          };
        },
      };

      const prodApp = createOpcServer(
        createProductionServerDepsFromEnv(baseEnv, {
          pool,
          bus,
          cwd: tempRoot,
          actionAdapter: prodAdapter,
          autoStartWorkers: false,
        }),
      );

      try {
        const prodRt = getOpcServerBackgroundRuntime(prodApp)!;
        expect(prodRt).toBeDefined();

        const tProd = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-tprod-ok:${randomUUID()}`,
          title: 'Prod Wired Outbound Dispatch Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: '执行生产动作', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tProd.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-tprod-ok-ready:${randomUUID()}`,
        });

        const prodTick1 = await prodRt.tick();
        expect(prodTick1.errors).toEqual([]);
        expect(prodTick1.executedSteps).toBe(1);
        expect(prodAdapterCalls).toBe(0);

        const prodIntent = (
          await pool.query<{ id: string; params_hash: string }>(
            'SELECT id, params_hash FROM opc.action_intent WHERE company_id = $1 AND step_id = $2',
            [co.companyId, tProd.result.steps[0]!.stepId],
          )
        ).rows[0]!;
        const prodApproval = (
          await pool.query<{ id: string }>(
            'SELECT id FROM opc.approval WHERE company_id = $1 AND action_intent_id = $2',
            [co.companyId, prodIntent.id],
          )
        ).rows[0]!;
        await approveAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          approvalId: prodApproval.id as never,
          expectedParamsHash: prodIntent.params_hash,
          idempotencyKey: `s2-prod-approve:${randomUUID()}`,
        });

        const prodTick2 = await prodRt.tick();
        expect(prodTick2.errors).toEqual([]);
        expect(prodTick2.executedSteps).toBe(1);
        expect(prodAdapterCalls).toBe(1);

        const prodStepAfter = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [co.companyId, tProd.result.steps[0]!.stepId],
          )
        ).rows[0]!;
        expect(prodStepAfter.status).toBe('VERIFYING');
      } finally {
        await prodApp.close();
      }

      const unconfiguredApp = createOpcServer(
        createProductionServerDepsFromEnv(baseEnv, {
          pool,
          bus,
          cwd: tempRoot,
          autoStartWorkers: false,
        }),
      );

      try {
        const unconfiguredRt = getOpcServerBackgroundRuntime(unconfiguredApp)!;
        expect(unconfiguredRt).toBeDefined();

        const tUnconf = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-tunconf:${randomUUID()}`,
          title: 'Unconfigured Outbound Dispatch Blocked Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: '未配置适配器动作拦截', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tUnconf.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-tunconf-ready:${randomUUID()}`,
        });

        const unconfTick1 = await unconfiguredRt.tick();
        expect(unconfTick1.errors).toEqual([]);
        expect(unconfTick1.executedSteps).toBe(1);

        const unconfIntent = (
          await pool.query<{ id: string; params_hash: string }>(
            'SELECT id, params_hash FROM opc.action_intent WHERE company_id = $1 AND step_id = $2',
            [co.companyId, tUnconf.result.steps[0]!.stepId],
          )
        ).rows[0]!;
        const unconfApproval = (
          await pool.query<{ id: string }>(
            'SELECT id FROM opc.approval WHERE company_id = $1 AND action_intent_id = $2',
            [co.companyId, unconfIntent.id],
          )
        ).rows[0]!;
        await approveAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          approvalId: unconfApproval.id as never,
          expectedParamsHash: unconfIntent.params_hash,
          idempotencyKey: `s2-unconf-approve:${randomUUID()}`,
        });

        const unconfTick2 = await unconfiguredRt.tick();
        expect(unconfTick2.errors.length).toBeGreaterThanOrEqual(1);

        const unconfStepAfter = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [co.companyId, tUnconf.result.steps[0]!.stepId],
          )
        ).rows[0]!;
        expect(unconfStepAfter.status).not.toBe('VERIFYING');
        expect(unconfStepAfter.status).not.toBe('SUCCEEDED');
        expect(prodAdapterCalls).toBe(1);
      } finally {
        await unconfiguredApp.close();
        await sseServer.close();
      }
    });
  }, 120_000);

  it('Session 2 CrossVerify Regressions (Batch 1 F-009 & Batch 2 F-002: Dead-Lease Pre-Handoff AUTHORIZED Block & Post-Handoff Adapter Error -> UNKNOWN Without Redispatch)', async () => {
    // Sub-case A: Dead-lease pre-handoff AUTHORIZED block
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-dead-lease-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Dead Lease Pre-Handoff Co',
        founderName: 'Founder Zhou',
        capMicroUsd: microUsd(100_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-dead:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-dead-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Dead Lease Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
        ],
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-dead-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Dead Lease Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      let deadLeaseAdapterCalls = 0;
      const deadLeaseAdapter: ExternalActionAdapterPort = {
        async dispatch(req) {
          deadLeaseAdapterCalls += 1;
          return {
            providerAccount: 'mock-smtp',
            receiptKey: `dead-lease:${req.dispatchAttemptId}`,
          };
        },
      };
      let modelCalls = 0;
      const deadLeaseGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-dead-lease',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(_req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          modelCalls += 1;
          const json =
            modelCalls === 1
              ? JSON.stringify({
                  type: 'prepare_action',
                  capabilityRef: 'email.send',
                  businessKey: 'dead-lease-pre-handoff-1',
                  params: { recipient: 'a@b.com', subject: 'Dead Lease', body: 'Test' },
                  requiresApproval: true,
                })
              : JSON.stringify({
                  type: 'complete',
                  summary: 'Should not complete when prior lease left AUTHORIZED attempt',
                  outputText: 'blocked',
                });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 80, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(40n) },
            usageReported: true,
          };
        },
      };

      const rt1 = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: deadLeaseGateway,
        mcpGateway,
        actionAdapter: deadLeaseAdapter,
        options: { enabled: true, autoStart: false },
      });

      const tDead = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-tdead:${randomUUID()}`,
        title: 'Dead Lease Pre-Handoff AUTHORIZED Block Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Dead lease pre-handoff step', executionTier: 'T1', maxRetries: 3 }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tDead.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-tdead-ready:${randomUUID()}`,
      });

      const dTick1 = await rt1.tick();
      expect(dTick1.errors).toEqual([]);
      expect(dTick1.executedSteps).toBe(1);
      expect(deadLeaseAdapterCalls).toBe(0);

      const deadStepId = tDead.result.steps[0]!.stepId;
      const deadIntent = (
        await pool.query<{ id: string; params_hash: string }>(
          'SELECT id, params_hash FROM opc.action_intent WHERE company_id = $1 AND step_id = $2',
          [co.companyId, deadStepId],
        )
      ).rows[0]!;
      const deadAppr = (
        await pool.query<{ id: string }>(
          'SELECT id FROM opc.approval WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, deadIntent.id],
        )
      ).rows[0]!;
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        approvalId: deadAppr.id as never,
        expectedParamsHash: deadIntent.params_hash,
        idempotencyKey: `s2-dead-approve:${randomUUID()}`,
      });

      await wakeDueWaits(pool, co.companyId);
      const manualClaim = await claimStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        stepId: deadStepId,
        idempotencyKey: `s2-dead-manual-claim:${randomUUID()}`,
      });
      await commitAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-dead-manual-commit:${randomUUID()}`,
        actionIntentId: deadIntent.id as never,
        leaseId: manualClaim.result.leaseId,
        fencingEpoch: manualClaim.result.fencingEpoch,
        approvalId: deadAppr.id as never,
      });

      await pool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '1 second'
         WHERE company_id = $1 AND id = $2`,
        [co.companyId, manualClaim.result.leaseId],
      );

      const rt2 = new OpcServerBackgroundRuntime({
        pool,
        bus: new CommandBus(pool),
        artifactStore,
        modelGateway: deadLeaseGateway,
        mcpGateway,
        actionAdapter: deadLeaseAdapter,
        options: { enabled: true, autoStart: false },
      });
      const dTick2 = await rt2.tick();
      expect(dTick2.errors).toEqual([]);
      expect(dTick2.executedSteps).toBe(0);
      expect(deadLeaseAdapterCalls).toBe(0);

      const deadStepAfter = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, deadStepId],
        )
      ).rows[0]!;
      expect(deadStepAfter.status).not.toBe('VERIFYING');
      expect(deadStepAfter.status).not.toBe('SUCCEEDED');

      const deadAttempt = (
        await pool.query<{ status: string; lease_id: string | null }>(
          'SELECT status, lease_id FROM opc.dispatch_attempt WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, deadIntent.id],
        )
      ).rows[0]!;
      expect(deadAttempt.status).toBe('AUTHORIZED');
      expect(deadAttempt.lease_id).toBe(manualClaim.result.leaseId);
    });

    // Sub-case B: Post-handoff adapter exception -> UNKNOWN without redispatch
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-post-err-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Post-Handoff Adapter Error Co',
        founderName: 'Founder Wu',
        capMicroUsd: microUsd(100_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-posterr:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-posterr-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Post Handoff Error Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
        ],
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-posterr-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Post Handoff Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      let adapterCalls = 0;
      const failingAdapter: ExternalActionAdapterPort = {
        async dispatch() {
          adapterCalls += 1;
          throw new Error('network_timeout_after_handoff');
        },
      };
      let errModelCalls = 0;
      const errGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-posterr',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(_req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          errModelCalls += 1;
          const json =
            errModelCalls === 1
              ? JSON.stringify({
                  type: 'prepare_action',
                  capabilityRef: 'email.send',
                  businessKey: 'post-handoff-timeout-1',
                  params: { recipient: 'a@b.com', subject: 'Timeout', body: 'Test' },
                  requiresApproval: true,
                })
              : JSON.stringify({
                  type: 'complete',
                  summary: 'Should never complete with UNKNOWN action',
                  outputText: 'blocked',
                });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 80, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(40n) },
            usageReported: true,
          };
        },
      };

      const rt1 = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: errGateway,
        mcpGateway,
        actionAdapter: failingAdapter,
        options: { enabled: true, autoStart: false },
      });

      const tErr = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-tposterr:${randomUUID()}`,
        title: 'Post-Handoff Adapter Error UNKNOWN Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Adapter timeout step', executionTier: 'T1', maxRetries: 3 }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tErr.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-tposterr-ready:${randomUUID()}`,
      });

      const eTick1 = await rt1.tick();
      expect(eTick1.errors).toEqual([]);
      expect(eTick1.executedSteps).toBe(1);
      expect(adapterCalls).toBe(0);

      const errStepId = tErr.result.steps[0]!.stepId;
      const errIntentBefore = (
        await pool.query<{ id: string; params_hash: string }>(
          'SELECT id, params_hash FROM opc.action_intent WHERE company_id = $1 AND step_id = $2',
          [co.companyId, errStepId],
        )
      ).rows[0]!;
      const errAppr = (
        await pool.query<{ id: string }>(
          'SELECT id FROM opc.approval WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, errIntentBefore.id],
        )
      ).rows[0]!;
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        approvalId: errAppr.id as never,
        expectedParamsHash: errIntentBefore.params_hash,
        idempotencyKey: `s2-posterr-approve:${randomUUID()}`,
      });

      const eTick2 = await rt1.tick();
      expect(eTick2.errors.some((e) => e.includes('network_timeout_after_handoff'))).toBe(true);
      expect(adapterCalls).toBe(1);

      const attemptAfterErr = (
        await pool.query<{ status: string; error_detail: string | null }>(
          'SELECT status, error_detail FROM opc.dispatch_attempt WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, errIntentBefore.id],
        )
      ).rows[0]!;
      expect(attemptAfterErr.status).toBe('UNKNOWN');
      expect(attemptAfterErr.error_detail).toContain('network_timeout_after_handoff');

      const intentAfterErr = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.action_intent WHERE company_id = $1 AND id = $2',
          [co.companyId, errIntentBefore.id],
        )
      ).rows[0]!;
      expect(intentAfterErr.status).toBe('UNKNOWN');

      // Expire lease & run second runtime -> ZERO redispatch, step stays blocked (NOT VERIFYING/SUCCEEDED)
      await pool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '1 second'
         WHERE company_id = $1 AND task_id = $2 AND active = true`,
        [co.companyId, tErr.result.taskId],
      );
      const rt2 = new OpcServerBackgroundRuntime({
        pool,
        bus: new CommandBus(pool),
        artifactStore,
        modelGateway: errGateway,
        mcpGateway,
        actionAdapter: failingAdapter,
        options: { enabled: true, autoStart: false },
      });
      const eTick3 = await rt2.tick();
      expect(eTick3.errors).toEqual([]);
      expect(eTick3.executedSteps).toBe(0);
      expect(adapterCalls).toBe(1);

      const attemptsTotal = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.dispatch_attempt WHERE company_id = $1 AND action_intent_id = $2',
          [co.companyId, errIntentBefore.id],
        )
      ).rows[0]!;
      expect(Number(attemptsTotal.c)).toBe(1);

      const errStepAfter = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, errStepId],
        )
      ).rows[0]!;
      expect(errStepAfter.status).not.toBe('VERIFYING');
      expect(errStepAfter.status).not.toBe('SUCCEEDED');
    });
  }, 120_000);

  it('Session 2 CrossVerify Regressions (Batch 2 F-006 & Batch 3 F-006: ACL-Enforced Execution RAG in Prompt & Sources, Multi-Reader Deliverable ACL & Capability Quarantine)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-rag-acl-${randomUUID()}`));
      const embeddingProvider = new DeterministicEmbeddingProvider();
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Execution RAG ACL & Multi-Reader Co',
        founderName: 'Founder Xu',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-rag:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-rag-worker:${randomUUID()}`,
        kind: 'service',
        name: 'RAG Execution Service Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
          'capability.publish',
        ],
        issueApiToken: true,
      });
      await grantPermission(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        targetPrincipalId: workerSvc.result.principalId,
        permission: 'memory.read',
        scopeRef: 'private:founder-only',
        idempotencyKey: `s2-rag-grant-mem:${randomUUID()}`,
      });
      await grantPermission(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        targetPrincipalId: workerSvc.result.principalId,
        permission: 'memory.read',
        scopeRef: 'private:founder-rag',
        idempotencyKey: `s2-rag-grant-exp:${randomUUID()}`,
      });

      const reviewerHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-rag-reviewer:${randomUUID()}`,
        kind: 'human',
        name: 'Capability Reviewer Human',
        permissions: ['view.query', 'step.verify', 'capability.publish'],
        issueApiToken: true,
      });
      const otherHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-rag-other:${randomUUID()}`,
        kind: 'human',
        name: 'Restricted Reader Colleague',
        permissions: ['view.query', 'org.request.route'],
        issueApiToken: true,
      });

      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-rag-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Execution RAG Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      const shaHex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

      // Register & activate a healthy capability linked to the allowed execution experience
      const healthyReg = await registerCapabilityVersion(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-cap-healthy-reg:${randomUUID()}`,
        slug: 'skill.deployment-audit-analyzer',
        kind: 'Skill',
        description: 'Healthy deployment audit skill',
        contentHash: shaHex('healthy-cap-v1'),
        spec: { executable: true },
        worstCaseCostMicroUsd: microUsd(5_000n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: co.companyId,
        actorPrincipalId: reviewerHuman.result.principalId,
        idempotencyKey: `s2-cap-healthy-eval:${randomUUID()}`,
        capabilityVersionId: healthyReg.result.version.versionId,
        datasetRef: 'holdout:deploy-audit',
        datasetHash: shaHex('holdout-deploy-audit'),
        rubricHash: shaHex('rubric-deploy-audit'),
        verdict: 'PASS',
        profileMetrics: {
          sampleSize: 4,
          observedPasses: 4,
          unknownCount: 0,
          p95LatencyMs: 50,
          avgCostMicroUsd: microUsd(500n),
        },
      });
      const healthyPub = await publishCapability(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-cap-healthy-pub:${randomUUID()}`,
        capabilityId: healthyReg.result.capability.capabilityId,
        capabilityVersionId: healthyReg.result.version.versionId,
        targetStatus: 'ACTIVE',
        reason: 'Healthy active capability for execution RAG',
      });

      // Register, activate, and quarantine a second capability for the denied execution experience
      const quarantinedReg = await registerCapabilityVersion(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-cap-quar-reg:${randomUUID()}`,
        slug: 'skill.quarantined-audit-analyzer',
        kind: 'Skill',
        description: 'Quarantined deployment audit skill',
        contentHash: shaHex('quarantined-cap-v1'),
        spec: { executable: true },
        worstCaseCostMicroUsd: microUsd(5_000n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: co.companyId,
        actorPrincipalId: reviewerHuman.result.principalId,
        idempotencyKey: `s2-cap-quar-eval:${randomUUID()}`,
        capabilityVersionId: quarantinedReg.result.version.versionId,
        datasetRef: 'holdout:deploy-audit-q',
        datasetHash: shaHex('holdout-deploy-audit-q'),
        rubricHash: shaHex('rubric-deploy-audit-q'),
        verdict: 'PASS',
        profileMetrics: {
          sampleSize: 4,
          observedPasses: 4,
          unknownCount: 0,
          p95LatencyMs: 50,
          avgCostMicroUsd: microUsd(500n),
        },
      });
      const quarantinedPub = await publishCapability(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-cap-quar-pub:${randomUUID()}`,
        capabilityId: quarantinedReg.result.capability.capabilityId,
        capabilityVersionId: quarantinedReg.result.version.versionId,
        targetStatus: 'ACTIVE',
        reason: 'Initial publish prior to quarantine',
      });

      // Seed Founder private memory (visible to Founder & workerSvc via scoped memory.read, hidden from otherHuman)
      const founderMem = await proposeMemory(bus, embeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-mem-founder:${randomUUID()}`,
        scopeRef: 'private:founder-only',
        factKey: 'founder.private.audit.rule',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Founder Private Deployment Audit Rule',
        contentText:
          'PRIVATE_MEM_FOUNDER_MARKER deployment audit workflow analysis requires strict rollback checks.',
        sourceRef: 'private://founder-audit-rule',
        purpose: 'general',
        rightsRef: 'restricted',
      });
      const founderMemVerified = await verifyMemory(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-mem-founder-v:${randomUUID()}`,
        memoryId: founderMem.result.memory.memoryId,
        version: founderMem.result.memory.version,
        verdict: 'PASS',
        evidenceRefs: ['verify:founder-mem'],
      });
      await promoteMemory(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-mem-founder-p:${randomUUID()}`,
        memoryId: founderMem.result.memory.memoryId,
        expectedVersion: founderMemVerified.result.memory.version,
      });

      // Seed 1 accessible execution experience (EXEC_RAG_ALLOWED_MARKER) & 1 restricted experience (EXEC_RAG_DENIED_MARKER)
      const allowedExp = await recordExecutionExperience(bus, embeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-exp-allowed:${randomUUID()}`,
        capabilityId: healthyPub.result.capability.capabilityId,
        capabilityVersionId: healthyPub.result.version.versionId,
        scopeRef: 'private:founder-rag',
        purpose: 'execution_feedback',
        rightsRef: 'internal',
        outcomeKind: 'SUCCESS',
        summaryText:
          'EXEC_RAG_ALLOWED_MARKER deployment audit workflow analysis completed cleanly with deterministic checks.',
        costMicroUsd: microUsd(400n),
        durationMs: 120,
      });

      await recordExecutionExperience(bus, embeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: otherHuman.result.principalId,
        idempotencyKey: `s2-exp-denied:${randomUUID()}`,
        capabilityId: quarantinedPub.result.capability.capabilityId,
        capabilityVersionId: quarantinedPub.result.version.versionId,
        scopeRef: 'private:other-only',
        purpose: 'execution_feedback',
        rightsRef: 'restricted',
        outcomeKind: 'SUCCESS',
        summaryText:
          'EXEC_RAG_DENIED_MARKER deployment audit workflow analysis confidential colleague note.',
        costMicroUsd: microUsd(400n),
        durationMs: 120,
      });

      await quarantineOrRevokeCapability(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        capabilityId: quarantinedPub.result.capability.capabilityId,
        action: 'QUARANTINE',
        reason: 'Quarantined capability must hide linked execution experience',
        idempotencyKey: `s2-cap-quar-now:${randomUUID()}`,
      });

      const capturedPrompts: string[] = [];
      const ragGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-rag',
          modelId: 'codex/gpt-6.1-terra',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          const promptText = req.messages
            .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
            .join('\n');
          capturedPrompts.push(promptText);
          const json = JSON.stringify({
            type: 'complete',
            summary: 'Completed deployment audit workflow analysis using authorized RAG sources',
            outputText: '## Deployment Audit Analysis\n\nVerified with authorized experience and rule.',
          });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 120, outputTokens: 60, costMicroUsd: nonNegativeMicroUsd(80n) },
            usageReported: true,
          };
        },
      };

      const app = createOpcServer({
        pool,
        bus,
        artifactStore,
        modelGateway: ragGateway,
        mcpGateway,
        embeddingProvider,
      });
      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: ragGateway,
        mcpGateway,
        embeddingProvider,
        options: { enabled: true, autoStart: false },
      });

      try {
        const tRag = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-trag:${randomUUID()}`,
          title: 'deployment audit workflow analysis',
          goal: 'Perform deployment audit workflow analysis using historical execution experiences',
          envelopeId: env.result.envelopeId,
          steps: [
            {
              stepKey: 's_rag',
              title: 'deployment audit workflow analysis step',
              executionTier: 'T2',
              assignedPrincipalId: workerSvc.result.principalId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tRag.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-trag-ready:${randomUUID()}`,
        });

        const ragTick = await rt.tick();
        expect(ragTick.errors).toEqual([]);
        expect(ragTick.executedSteps).toBe(1);
        expect(capturedPrompts).toHaveLength(1);
        expect(capturedPrompts[0]).toContain('EXEC_RAG_ALLOWED_MARKER');
        expect(capturedPrompts[0]).toContain('PRIVATE_MEM_FOUNDER_MARKER');
        expect(capturedPrompts[0]).not.toContain('EXEC_RAG_DENIED_MARKER');

        // Multi-reader deliverable ACL: Founder sees BOTH authorized private memory & authorized execution_rag
        const founderDelivRes = await app.inject({
          method: 'GET',
          url: `/api/tasks/${tRag.result.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(founderDelivRes.statusCode).toBe(200);
        const founderSources = (
          founderDelivRes.json() as {
            steps: Array<{
              sources: Array<{ kind: string; id: string; excerptSummary?: string | null }>;
            }>;
          }
        ).steps[0]!.sources;
        expect(
          founderSources.some(
            (s) =>
              s.kind === 'execution_rag' &&
              s.id === allowedExp.result.experienceId &&
              (s.excerptSummary ?? '').includes('EXEC_RAG_ALLOWED_MARKER'),
          ),
        ).toBe(true);
        expect(
          founderSources.some(
            (s) =>
              s.kind === 'memory' &&
              s.id === founderMem.result.memory.memoryId &&
              (s.excerptSummary ?? '').includes('PRIVATE_MEM_FOUNDER_MARKER'),
          ),
        ).toBe(true);
        expect(JSON.stringify(founderSources)).not.toContain('EXEC_RAG_DENIED_MARKER');

        // Multi-reader deliverable ACL: unauthorized otherHuman sees NEITHER private memory NOR private execution_rag
        const otherDelivRes = await app.inject({
          method: 'GET',
          url: `/api/tasks/${tRag.result.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${otherHuman.result.apiToken!}` },
        });
        expect(otherDelivRes.statusCode).toBe(200);
        const otherSources = (
          otherDelivRes.json() as {
            steps: Array<{ sources: Array<{ kind: string; id: string }> }>;
          }
        ).steps[0]!.sources;
        expect(otherSources.some((s) => s.id === founderMem.result.memory.memoryId)).toBe(false);
        expect(otherSources.some((s) => s.id === allowedExp.result.experienceId)).toBe(false);

        // Quarantine the capability linked to the execution-RAG source -> immediately filtered out for Founder!
        await quarantineOrRevokeCapability(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          capabilityId: healthyPub.result.capability.capabilityId,
          action: 'QUARANTINE',
          reason: 'Quarantine healthy capability post-delivery',
          idempotencyKey: `s2-cap-healthy-quar:${randomUUID()}`,
        });

        const founderAfterQuarRes = await app.inject({
          method: 'GET',
          url: `/api/tasks/${tRag.result.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(founderAfterQuarRes.statusCode).toBe(200);
        const founderAfterQuarSources = (
          founderAfterQuarRes.json() as {
            steps: Array<{ sources: Array<{ kind: string; id: string }> }>;
          }
        ).steps[0]!.sources;
        expect(
          founderAfterQuarSources.some((s) => s.id === allowedExp.result.experienceId),
        ).toBe(false);
        expect(
          founderAfterQuarSources.some((s) => s.id === founderMem.result.memory.memoryId),
        ).toBe(true);
      } finally {
        await app.close();
      }
    });
  }, 120_000);

  it('Session 2 Round 3 CrossVerify Regressions (B1 F-003 Spoofed Coordinator SoD, B1 F-010 Forward/Invalid Step Deps, B1 F-006 Pre-Register Revocation Wake, B1 F-009 Handed-Off Unknown & Restart, B1 F-011 Checkpoint Pending Approval Wait Recovery, B2 F-001 Non-Owner HTTP Clarification 404, B2 F-004 Describe-Only Gateway Exclusion, B3 F-004 Payment BusinessKey & Recipient Sanitization)', async () => {
    // Block 1: HTTP + Kernel regressions (Checks 1, 2, 3, 4A, 6, 8)
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-r3-http-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Session 2 Round 3 HTTP & Kernel Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 12, maxRequests: 12, maxQueued: 24, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-r3-1:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Round 3 Worker Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
        ],
        issueApiToken: true,
      });

      // 1. Batch 1 F-003: Spoofed same-named service principal ('Founder Desk Coordinator') cannot become coordinator
      const spoofedService = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-spoof-coord:${randomUUID()}`,
        kind: 'service',
        name: 'Founder Desk Coordinator',
        permissions: ['view.query'],
      });
      const spoofedServiceId = spoofedService.result.principalId;
      const derivedCoordinatorId = deriveDefaultCoordinatorPrincipalId(co.companyId);
      expect(spoofedServiceId).not.toBe(derivedCoordinatorId);

      // 6 setup: Same-company non-owner human WITH task.transition + view.query grants
      const nonOwnerHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-nonowner:${randomUUID()}`,
        kind: 'human',
        name: 'Same Company Non-Owner Human',
        permissions: ['view.query', 'task.transition'],
        issueApiToken: true,
      });

      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Round 3 Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      const deskGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-s2-r3-desk',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          const lastUserMsg = [...req.messages].reverse().find((m) => m.role === 'user');
          const lastUserText =
            typeof lastUserMsg?.content === 'string'
              ? lastUserMsg.content
              : JSON.stringify(lastUserMsg?.content ?? '');

          let json: string;
          if (lastUserText.includes('TRIGGER_FORWARD_DEP_REV')) {
            json = JSON.stringify({
              mode: 'plan_revision',
              reply: '已生成包含前向依赖的新增步骤方案。',
              planRevision: {
                summary: '追加互相依赖的两个新步骤',
                impactSummary: '保留 s1 并追加依赖 step_second 的 step_first。',
                reuseStepKeys: ['s1'],
                cancelStepKeys: [],
                supersedeStepKeys: [],
                addedDimensions: [],
                addSteps: [
                  {
                    stepKey: 'step_first',
                    title: '第一步',
                    intensity: 'light',
                    dependsOnStepKeys: ['step_second'],
                  },
                  {
                    stepKey: 'step_second',
                    title: '第二步',
                    intensity: 'light',
                    dependsOnStepKeys: [],
                  },
                ],
              },
            });
          } else if (lastUserText.includes('TRIGGER_INVALID_DEP_REV')) {
            json = JSON.stringify({
              mode: 'plan_revision',
              reply: '尝试生成带有不存在依赖的修订方案。',
              planRevision: {
                summary: '包含无效依赖步骤',
                impactSummary: '应当因无效依赖在校验阶段被拒绝。',
                reuseStepKeys: ['s1'],
                cancelStepKeys: [],
                supersedeStepKeys: [],
                addedDimensions: [],
                addSteps: [
                  {
                    stepKey: 'step_bad',
                    title: '非法依赖',
                    intensity: 'light',
                    dependsOnStepKeys: ['nonexistent_step_key'],
                  },
                ],
              },
            });
          } else {
            json = JSON.stringify({ mode: 'qa', reply: 'OK' });
          }

          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 80, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(40n) },
            usageReported: true,
          };
        },
      };

      const app = createOpcServer({ pool, bus, artifactStore, modelGateway: deskGateway, mcpGateway });

      try {
        // Checks 1 & 2: Founder Desk plan_revision coordinator binding + forward/invalid dependsOnStepKeys
        const tDesk = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-r3-tdesk:${randomUUID()}`,
          title: 'Round 3 Coordinator & Forward Dep Task',
          steps: [
            {
              stepKey: 's1',
              title: '基础分析步骤',
              executionTier: 'T0',
              capabilityRef: 'text.analyze_sources',
              input: {
                arguments: {
                  sources: [{ id: 'd1', title: 'D1', text: '基础事实：成本 ¥100' }],
                  dimensions: ['成本'],
                },
              },
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tDesk.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-r3-tdesk-ready:${randomUUID()}`,
        });

        const deskThreadRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: { kind: 'task', taskId: tDesk.result.taskId },
        });
        expect(deskThreadRes.statusCode).toBe(200);
        const deskThreadId = (deskThreadRes.json() as { thread: { threadId: string } }).thread
          .threadId;

        const fwdChatRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: deskThreadId,
            messages: [{ role: 'user', content: 'TRIGGER_FORWARD_DEP_REV' }],
          },
        });
        expect(fwdChatRes.statusCode).toBe(200);
        const fwdChatJson = fwdChatRes.json() as {
          mode: string;
          assistantMessageId: string;
          planRevision: {
            revisionId: string;
            baseTaskVersion: number;
            basePlanVersion: number;
            addSteps: Array<Record<string, unknown>>;
          };
        };
        expect(fwdChatJson.mode).toBe('plan_revision');
        expect(fwdChatJson.planRevision.addSteps[0]!['dependsOnStepKeys']).toEqual(['step_second']);
        expect(fwdChatJson.planRevision.addSteps[1]!['dependsOnStepKeys']).toEqual([]);

        const persistedFwdMsg = (
          await pool.query<{ author_principal_id: string | null }>(
            `SELECT author_principal_id
             FROM opc.conversation_message
             WHERE company_id = $1 AND id = $2`,
            [co.companyId, fwdChatJson.assistantMessageId],
          )
        ).rows[0]!;
        expect(persistedFwdMsg.author_principal_id).toBe(derivedCoordinatorId);
        expect(persistedFwdMsg.author_principal_id).not.toBe(spoofedServiceId);

        // Synthetic plan_revision authored & proposed by spoofed same-named service -> 403 SEPARATION_OF_DUTIES_VIOLATION
        const spoofedRevId = randomUUID();
        const nextSeqRow = (
          await pool.query<{ next_seq: string | number }>(
            `SELECT COALESCE(MAX(seq_no), 0) + 1 AS next_seq
             FROM opc.conversation_message
             WHERE company_id = $1 AND thread_id = $2`,
            [co.companyId, deskThreadId],
          )
        ).rows[0]!;
        await pool.query(
          `INSERT INTO opc.conversation_message (
             company_id, id, thread_id, seq_no, role, author_principal_id, content,
             mode, request_id, request_digest, turn_state, meta_json
           ) VALUES (
             $1, $2, $3, $4, 'assistant', $5, 'Spoofed coordinator plan revision',
             'plan_revision', NULL, NULL, 'COMPLETED', $6::jsonb
           )`,
          [
            co.companyId,
            randomUUID(),
            deskThreadId,
            Number(nextSeqRow.next_seq),
            spoofedServiceId,
            JSON.stringify({
              planRevision: {
                revisionId: spoofedRevId,
                targetTaskId: tDesk.result.taskId,
                baseTaskVersion: fwdChatJson.planRevision.baseTaskVersion,
                basePlanVersion: fwdChatJson.planRevision.basePlanVersion,
                proposerPrincipalId: spoofedServiceId,
                summary: 'Spoofed coordinator revision',
                impactSummary: 'Must be rejected by coordinator ID check',
                reuseStepKeys: ['s1'],
                cancelStepKeys: [],
                supersedeStepKeys: [],
                addSteps: [{ title: 'Spoofed step', intensity: 'light' }],
                willInvalidateApprovals: false,
              },
            }),
          ],
        );

        const spoofedReplanRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tDesk.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: fwdChatJson.planRevision.baseTaskVersion,
            expectedPlanVersion: fwdChatJson.planRevision.basePlanVersion,
            revisionId: spoofedRevId,
            changeSummary: 'Spoofed coordinator revision',
            reuseStepKeys: ['s1'],
            cancelStepKeys: [],
            supersedeStepKeys: [],
            addSteps: [{ title: 'Spoofed step', intensity: 'light' }],
            idempotencyKey: `s2-r3-spoof-replan:${randomUUID()}`,
          },
        });
        expect(spoofedReplanRes.statusCode).toBe(403);
        expect((spoofedReplanRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'SEPARATION_OF_DUTIES_VIOLATION',
        );

        // 2 (part 2). Invalid dependency key rejected with HTTP 400 VALIDATION_ERROR instead of silently dropped
        const invalidDepChatRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: deskThreadId,
            messages: [{ role: 'user', content: 'TRIGGER_INVALID_DEP_REV' }],
          },
        });
        expect(invalidDepChatRes.statusCode).toBe(400);
        expect((invalidDepChatRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'VALIDATION_ERROR',
        );

        // 3. Batch 1 F-006: Pre-registration approval revocation wakes register_wait immediately
        const tPreRevoke = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-r3-c3-task:${randomUUID()}`,
          title: 'Pre-Registration Approval Revocation Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: 'Prepare before register_wait', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tPreRevoke.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-r3-c3-ready:${randomUUID()}`,
        });
        const c3StepId = tPreRevoke.result.steps[0]!.stepId;
        const claim3 = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: c3StepId,
          idempotencyKey: `s2-r3-c3-claim:${randomUUID()}`,
        });
        const prep3 = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c3-prep:${randomUUID()}`,
          taskId: tPreRevoke.result.taskId,
          stepId: c3StepId,
          runId: claim3.result.runId,
          capabilityRef: 'email.send',
          businessKey: `r3-c3-bk:${randomUUID()}`,
          params: { recipient: 'partner@example.com', subject: 'Revoke before wait', body: 'Hello' },
          requiresApproval: true,
        });
        expect(prep3.result.approvalId).not.toBeNull();

        const c3TaskVer = Number(
          (
            await pool.query<{ version: string | number }>(
              'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
              [co.companyId, tPreRevoke.result.taskId],
            )
          ).rows[0]!.version,
        );
        const c3Replan = await replanTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          proposerPrincipalId: workerSvc.result.principalId,
          taskId: tPreRevoke.result.taskId,
          expectedVersion: c3TaskVer,
          expectedPlanVersion: 1,
          changeSummary: 'Revoke pending approval before worker registers wait',
          reuseStepKeys: ['s1'],
          invalidateAllPendingApprovals: true,
          idempotencyKey: `s2-r3-c3-replan:${randomUUID()}`,
        });
        expect(c3Replan.result.invalidatedApprovalIds).toContain(prep3.result.approvalId);

        const c3ApprAfter = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.approval WHERE company_id = $1 AND id = $2',
            [co.companyId, prep3.result.approvalId],
          )
        ).rows[0]!;
        expect(c3ApprAfter.status).toBe('REVOKED');

        const c3WaitRes = await submitStepOutcome(bus, {
          kind: 'register_wait',
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          taskId: tPreRevoke.result.taskId,
          stepId: c3StepId,
          runId: claim3.result.runId,
          leaseId: claim3.result.leaseId,
          fencingEpoch: claim3.result.fencingEpoch,
          anchorId: claim3.result.anchorId,
          anchorSequence: claim3.result.anchorSequence,
          waitKind: 'EVENT',
          matchEventType: 'action.approved',
          matchCorrelationKey: prep3.result.actionIntentId,
          idempotencyKey: `s2-r3-c3-regwait:${randomUUID()}`,
        });
        if (c3WaitRes.result.kind !== 'register_wait') {
          throw new Error(`Expected register_wait, got ${c3WaitRes.result.kind}`);
        }
        expect(c3WaitRes.result.wokenImmediately).toBe(true);
        expect(c3WaitRes.result.waitState).toBe('CONSUMED');
        expect(c3WaitRes.result.stepStatus).toBe('READY_TO_RESUME');
        expect(c3WaitRes.result.runStatus).toBe('CHECKPOINTED');

        // 4 (part A). Batch 1 F-009: Post-lease-loss recordHandedOffAttemptUnknown & AUTHORIZED rejection
        const tHandoff = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-r3-c4-task:${randomUUID()}`,
          title: 'Post-Lease-Loss Handed-Off Unknown Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: 'Handoff then lose lease', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tHandoff.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-r3-c4-ready:${randomUUID()}`,
        });
        const c4StepId = tHandoff.result.steps[0]!.stepId;
        const claim4 = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: c4StepId,
          idempotencyKey: `s2-r3-c4-claim:${randomUUID()}`,
        });
        const prep4 = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c4-prep:${randomUUID()}`,
          taskId: tHandoff.result.taskId,
          stepId: c4StepId,
          runId: claim4.result.runId,
          capabilityRef: 'email.send',
          businessKey: `r3-c4-bk:${randomUUID()}`,
          params: { recipient: 'ext@example.com', subject: 'Slow call', body: 'Payload' },
          requiresApproval: true,
        });
        await approveAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          approvalId: prep4.result.approvalId!,
          expectedParamsHash: prep4.result.paramsHash,
          idempotencyKey: `s2-r3-c4-approve:${randomUUID()}`,
        });
        const commit4 = await commitAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c4-commit:${randomUUID()}`,
          actionIntentId: prep4.result.actionIntentId,
          leaseId: claim4.result.leaseId,
          fencingEpoch: claim4.result.fencingEpoch,
          approvalId: prep4.result.approvalId!,
        });
        await markAttemptHandoff(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c4-handoff:${randomUUID()}`,
          dispatchAttemptId: commit4.result.dispatchAttemptId,
          leaseId: claim4.result.leaseId,
          fencingEpoch: claim4.result.fencingEpoch,
        });

        // Also prepare/approve/commit a pre-handoff AUTHORIZED attempt on the same run before expiring lease
        const prepAuthOnly = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c4-prep-auth:${randomUUID()}`,
          taskId: tHandoff.result.taskId,
          stepId: c4StepId,
          runId: claim4.result.runId,
          capabilityRef: 'email.send',
          businessKey: `r3-c4-auth-only:${randomUUID()}`,
          params: { recipient: 'auth@example.com', subject: 'Pre-handoff', body: 'Not handed off' },
          requiresApproval: true,
        });
        await approveAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          approvalId: prepAuthOnly.result.approvalId!,
          expectedParamsHash: prepAuthOnly.result.paramsHash,
          idempotencyKey: `s2-r3-c4-approve-auth:${randomUUID()}`,
        });
        const commitAuthOnly = await commitAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c4-commit-auth:${randomUUID()}`,
          actionIntentId: prepAuthOnly.result.actionIntentId,
          leaseId: claim4.result.leaseId,
          fencingEpoch: claim4.result.fencingEpoch,
          approvalId: prepAuthOnly.result.approvalId!,
        });

        // Deactivate & expire the lease in DB
        await pool.query(
          `UPDATE opc.lease
           SET active = false,
               expires_at = clock_timestamp() - interval '1 second'
           WHERE id = $1`,
          [claim4.result.leaseId],
        );

        // Pre-handoff AUTHORIZED attempt MUST be rejected with INVALID_STATE_TRANSITION
        await expect(
          recordHandedOffAttemptUnknown(bus, {
            companyId: co.companyId,
            actorPrincipalId: workerSvc.result.principalId,
            idempotencyKey: `s2-r3-c4-auth-rej:${randomUUID()}`,
            dispatchAttemptId: commitAuthOnly.result.dispatchAttemptId,
            errorDetail: 'must reject non-handed-off AUTHORIZED attempt',
          }),
        ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });

        // Handed-off attempt succeeds WITHOUT active lease -> UNKNOWN, then independent reconciler resolves cleanly
        const unknown4 = await recordHandedOffAttemptUnknown(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c4-unknown:${randomUUID()}`,
          dispatchAttemptId: commit4.result.dispatchAttemptId,
          errorDetail: 'lease lost during slow outbound call',
        });
        expect(unknown4.result.attemptStatus).toBe('UNKNOWN');
        expect(unknown4.result.intentStatus).toBe('UNKNOWN');

        const reconciled4 = await reconcileFact(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-r3-c4-reconcile:${randomUUID()}`,
          dispatchAttemptId: commit4.result.dispatchAttemptId,
          resolvedAttemptStatus: 'NO_EFFECT',
          resolvedIntentStatus: 'FAILED',
          evidenceRef: 'reconcile:r3-post-lease-loss',
          notes: 'Independent reconciler resolved UNKNOWN attempt after lease loss',
        });
        expect(reconciled4.result.attemptStatus).toBe('NO_EFFECT');
        expect(reconciled4.result.intentStatus).toBe('FAILED');

        // 6. Batch 2 F-001: HTTP POST /api/founder-desk/clarifications/:id/answer rejects same-company non-owner human (with task.transition + view.query) with 404
        const tClar = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-r3-c6-task:${randomUUID()}`,
          title: 'HTTP Non-Owner Clarification Ownership Task',
          steps: [
            { stepKey: 's_thread', title: 'Task-thread clarification', executionTier: 'T1' },
            { stepKey: 's_threadless', title: 'Threadless clarification', executionTier: 'T1' },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tClar.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-r3-c6-ready:${randomUUID()}`,
        });

        const clarTaskThreadRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: { kind: 'task', taskId: tClar.result.taskId },
        });
        expect(clarTaskThreadRes.statusCode).toBe(200);
        const clarTaskThreadId = (clarTaskThreadRes.json() as { thread: { threadId: string } })
          .thread.threadId;

        const claimClarThread = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: tClar.result.steps[0]!.stepId,
          idempotencyKey: `s2-r3-c6-claim-1:${randomUUID()}`,
        });
        const clarThreadSubmit = await submitStepOutcome(bus, {
          kind: 'request_clarification',
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          taskId: tClar.result.taskId,
          stepId: tClar.result.steps[0]!.stepId,
          runId: claimClarThread.result.runId,
          leaseId: claimClarThread.result.leaseId,
          fencingEpoch: claimClarThread.result.fencingEpoch,
          anchorId: claimClarThread.result.anchorId,
          anchorSequence: claimClarThread.result.anchorSequence,
          threadId: clarTaskThreadId,
          question: '请确认任务线程中的澄清问题？',
          rationale: '确认非任务拥有者无法通过 HTTP 回答任务线程澄清',
          options: ['选项A', '选项B'],
          resumeHint: '回答后继续',
          idempotencyKey: `s2-r3-c6-clar-1:${randomUUID()}`,
        });
        if (clarThreadSubmit.result.kind !== 'request_clarification') {
          throw new Error(`Expected request_clarification, got ${clarThreadSubmit.result.kind}`);
        }

        const claimClarThreadless = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: tClar.result.steps[1]!.stepId,
          idempotencyKey: `s2-r3-c6-claim-2:${randomUUID()}`,
        });
        const clarThreadlessSubmit = await submitStepOutcome(bus, {
          kind: 'request_clarification',
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          taskId: tClar.result.taskId,
          stepId: tClar.result.steps[1]!.stepId,
          runId: claimClarThreadless.result.runId,
          leaseId: claimClarThreadless.result.leaseId,
          fencingEpoch: claimClarThreadless.result.fencingEpoch,
          anchorId: claimClarThreadless.result.anchorId,
          anchorSequence: claimClarThreadless.result.anchorSequence,
          question: '请确认无线程澄清问题？',
          rationale: '确认非任务拥有者无法通过 HTTP 回答无线程澄清',
          options: ['继续', '取消'],
          resumeHint: '回答后继续',
          idempotencyKey: `s2-r3-c6-clar-2:${randomUUID()}`,
        });
        if (clarThreadlessSubmit.result.kind !== 'request_clarification') {
          throw new Error(
            `Expected request_clarification, got ${clarThreadlessSubmit.result.kind}`,
          );
        }

        for (const clarId of [
          clarThreadSubmit.result.clarificationId,
          clarThreadlessSubmit.result.clarificationId,
        ]) {
          const nonOwnerAnswerRes = await app.inject({
            method: 'POST',
            url: `/api/founder-desk/clarifications/${clarId}/answer`,
            headers: { authorization: `Bearer ${nonOwnerHuman.result.apiToken!}` },
            payload: {
              answerText: 'Same-company non-owner colleague hijack attempt',
              idempotencyKey: `s2-r3-c6-ans:${randomUUID()}`,
            },
          });
          expect(nonOwnerAnswerRes.statusCode).toBe(404);
          expect((nonOwnerAnswerRes.json() as { error?: { code?: string } }).error?.code).toBe(
            'NOT_FOUND_OR_FORBIDDEN',
          );

          const clarRowAfter = (
            await pool.query<{ status: string }>(
              'SELECT status FROM opc.clarification_request WHERE company_id = $1 AND id = $2',
              [co.companyId, clarId],
            )
          ).rows[0]!;
          expect(clarRowAfter.status).toBe('OPEN');
        }

        // 8. Batch 3 F-004: Credential-bearing payment recipient AND businessKey both sanitized in GET /api/approvals
        const tPaySan = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `s2-r3-c8-task:${randomUUID()}`,
          title: 'Payment BusinessKey & Recipient Sanitization Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: 'Prepare credential-bearing payment', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: tPaySan.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `s2-r3-c8-ready:${randomUUID()}`,
        });
        const payClaim = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          stepId: tPaySan.result.steps[0]!.stepId,
          idempotencyKey: `s2-r3-c8-claim:${randomUUID()}`,
        });
        const payPrep = await prepareAction(bus, {
          companyId: co.companyId,
          actorPrincipalId: workerSvc.result.principalId,
          idempotencyKey: `s2-r3-c8-prep:${randomUUID()}`,
          taskId: tPaySan.result.taskId,
          stepId: tPaySan.result.steps[0]!.stepId,
          runId: payClaim.result.runId,
          capabilityRef: 'payment.transfer',
          businessKey: 'https://payuser:BIZ_SECRET_444@pay.example.invalid/tx?api_key=BIZ_KEY_555',
          params: {
            recipient:
              'https://rcpt:RCPT_SECRET_666@bank.example.invalid/acct?token=RCPT_TOK_777',
            amount: '25.00',
            currency: 'USD',
          },
          requiresApproval: true,
        });

        const approvalsRes = await app.inject({
          method: 'GET',
          url: '/api/approvals',
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(approvalsRes.statusCode).toBe(200);
        const approvalsJson = approvalsRes.json() as {
          approvals: Array<{
            approvalId: string;
            businessPreview?: { kind?: string } | null;
          }>;
        };
        const payAppr = approvalsJson.approvals.find(
          (a) => a.approvalId === payPrep.result.approvalId,
        );
        expect(payAppr).toBeDefined();
        expect(payAppr?.businessPreview?.kind).toBe('payment');

        const rawApprovalsPayload = JSON.stringify(approvalsJson);
        expect(rawApprovalsPayload).not.toContain('BIZ_SECRET_444');
        expect(rawApprovalsPayload).not.toContain('BIZ_KEY_555');
        expect(rawApprovalsPayload).not.toContain('RCPT_SECRET_666');
        expect(rawApprovalsPayload).not.toContain('RCPT_TOK_777');
      } finally {
        await app.close();
      }
    });

    // Block 2: Background runtime recovery checks (Check 5 & Check 4B HANDOFF_MARKED restart classification)
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-r3-rt-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Session 2 Round 3 Recovery Runtime Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-r3-2:${randomUUID()}`,
      });
      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-rt-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Round 3 Recovery Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.prepare',
          'action.commit',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
        ],
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-rt-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Round 3 Recovery Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie:${co.companyId}`],
      );

      let modelCalls = 0;
      let adapterCalls = 0;
      const spyGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-r3-recovery',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          modelCalls += 1;
          const json = JSON.stringify({
            type: 'complete',
            summary: 'Should never be called during recovery',
            outputText: 'unexpected',
          });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 40, outputTokens: 20, costMicroUsd: nonNegativeMicroUsd(20n) },
            usageReported: true,
          };
        },
      };
      const spyAdapter: ExternalActionAdapterPort = {
        async dispatch(req) {
          adapterCalls += 1;
          return {
            providerAccount: 'mock-smtp',
            receiptKey: `unexpected:${req.dispatchAttemptId}`,
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: spyGateway,
        mcpGateway,
        actionAdapter: spyAdapter,
        options: { enabled: true, autoStart: false },
      });

      // 5. Batch 1 F-011: Restart re-establishes WAITING_APPROVAL for recovered PENDING intent checkpointed before wait registration
      const tPendingCp = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-c5-task:${randomUUID()}`,
        title: 'Checkpoint Pending Approval Before Wait Registration Task',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Recover pending approval wait',
            executionTier: 'T1',
            maxRetries: 3,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tPendingCp.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-r3-c5-ready:${randomUUID()}`,
      });
      const c5StepId = tPendingCp.result.steps[0]!.stepId;
      const claim5 = await claimStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        stepId: c5StepId,
        idempotencyKey: `s2-r3-c5-claim:${randomUUID()}`,
      });
      const prep5 = await prepareAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-r3-c5-prep:${randomUUID()}`,
        taskId: tPendingCp.result.taskId,
        stepId: c5StepId,
        runId: claim5.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'r3-c5-pending-bk',
        params: { recipient: 'approver@example.com', subject: 'Checkpoint before wait', body: 'Hi' },
        requiresApproval: true,
      });

      await submitStepOutcome(bus, {
        kind: 'checkpoint',
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        taskId: tPendingCp.result.taskId,
        stepId: c5StepId,
        runId: claim5.result.runId,
        leaseId: claim5.result.leaseId,
        fencingEpoch: claim5.result.fencingEpoch,
        idempotencyKey: `s2-r3-c5-cp:${randomUUID()}`,
        payload: {
          schemaVersion: 1,
          iteration: 1,
          workingState: { lastPreparedActionIntentId: prep5.result.actionIntentId },
          evidenceRefs: [`action:${prep5.result.actionIntentId}`],
          episodicHistory: [],
          completedActionKeys: {
            'email.send:r3-c5-pending-bk': {
              actionIntentId: prep5.result.actionIntentId,
              approvalId: prep5.result.approvalId,
              status: prep5.result.status,
              requiresApproval: true,
              paramsHash: prep5.result.paramsHash,
            },
          },
          loopDetectorState: new LoopDetector().exportState(),
          totalModelCostMicroUsd: '0',
          totalToolCostMicroUsd: '0',
          modelCalls: 1,
          pendingQuotaTicketId: null,
          submittedArtifact: null,
          checkpointSeq: 1,
          slotSeq: 1,
          heartbeatSeq: 0,
        },
      });

      // Simulate worker crash after checkpointing BEFORE calling registerWait (expire lease)
      await pool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '1 second'
         WHERE company_id = $1 AND id = $2`,
        [co.companyId, claim5.result.leaseId],
      );

      const tick5 = await rt.tick();
      expect(tick5.errors).toEqual([]);
      expect(tick5.executedSteps).toBe(1);
      expect(modelCalls).toBe(0);
      expect(adapterCalls).toBe(0);

      const c5StepAfter = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, c5StepId],
        )
      ).rows[0]!;
      expect(c5StepAfter.status).toBe('WAITING');

      const c5WaitsAfter = (
        await pool.query<{ state: string; match_event_type: string | null; match_correlation_key: string | null }>(
          `SELECT state, match_event_type, match_correlation_key
           FROM opc.wait_registration
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC`,
          [co.companyId, c5StepId],
        )
      ).rows;
      expect(c5WaitsAfter).toHaveLength(1);
      expect(c5WaitsAfter[0]!.state).toBe('PENDING');
      expect(c5WaitsAfter[0]!.match_event_type).toBe('action.approved');
      expect(c5WaitsAfter[0]!.match_correlation_key).toBe(prep5.result.actionIntentId);

      const c5ResultsAfter = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
          [co.companyId, c5StepId],
        )
      ).rows[0]!;
      expect(Number(c5ResultsAfter.c)).toBe(0);

      // 4 (part B). Batch 1 F-009: Restart classification of HANDOFF_MARKED -> UNKNOWN via OpcServerBackgroundRuntime.tick()
      const tRestartHandoff = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-c4b-task:${randomUUID()}`,
        title: 'Restart Classification of HANDOFF_MARKED -> UNKNOWN Task',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Classify HANDOFF_MARKED on restart',
            executionTier: 'T1',
            maxRetries: 3,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tRestartHandoff.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-r3-c4b-ready:${randomUUID()}`,
      });
      const c4bStepId = tRestartHandoff.result.steps[0]!.stepId;
      const claim4b = await claimStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        stepId: c4bStepId,
        idempotencyKey: `s2-r3-c4b-claim:${randomUUID()}`,
      });
      const prep4b = await prepareAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-r3-c4b-prep:${randomUUID()}`,
        taskId: tRestartHandoff.result.taskId,
        stepId: c4bStepId,
        runId: claim4b.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'r3-c4b-handoff-restart-bk',
        params: { recipient: 'ext@example.com', subject: 'Crash after handoff', body: 'Payload' },
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        approvalId: prep4b.result.approvalId!,
        expectedParamsHash: prep4b.result.paramsHash,
        idempotencyKey: `s2-r3-c4b-approve:${randomUUID()}`,
      });
      const commit4b = await commitAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-r3-c4b-commit:${randomUUID()}`,
        actionIntentId: prep4b.result.actionIntentId,
        leaseId: claim4b.result.leaseId,
        fencingEpoch: claim4b.result.fencingEpoch,
        approvalId: prep4b.result.approvalId!,
      });
      await markAttemptHandoff(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `s2-r3-c4b-handoff:${randomUUID()}`,
        dispatchAttemptId: commit4b.result.dispatchAttemptId,
        leaseId: claim4b.result.leaseId,
        fencingEpoch: claim4b.result.fencingEpoch,
      });
      await submitStepOutcome(bus, {
        kind: 'checkpoint',
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        taskId: tRestartHandoff.result.taskId,
        stepId: c4bStepId,
        runId: claim4b.result.runId,
        leaseId: claim4b.result.leaseId,
        fencingEpoch: claim4b.result.fencingEpoch,
        idempotencyKey: `s2-r3-c4b-cp:${randomUUID()}`,
        payload: {
          schemaVersion: 1,
          iteration: 1,
          workingState: { lastPreparedActionIntentId: prep4b.result.actionIntentId },
          evidenceRefs: [`action:${prep4b.result.actionIntentId}`],
          episodicHistory: [],
          completedActionKeys: {
            'email.send:r3-c4b-handoff-restart-bk': {
              actionIntentId: prep4b.result.actionIntentId,
              approvalId: prep4b.result.approvalId,
              status: 'DISPATCHING',
              requiresApproval: true,
              paramsHash: prep4b.result.paramsHash,
            },
          },
          loopDetectorState: new LoopDetector().exportState(),
          totalModelCostMicroUsd: '0',
          totalToolCostMicroUsd: '0',
          modelCalls: 1,
          pendingQuotaTicketId: null,
          submittedArtifact: null,
          checkpointSeq: 1,
          slotSeq: 1,
          heartbeatSeq: 0,
        },
      });
      await pool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '1 second'
         WHERE company_id = $1 AND id = $2`,
        [co.companyId, claim4b.result.leaseId],
      );

      const tick4b = await rt.tick();
      expect(tick4b.errors).toEqual([]);
      expect(tick4b.executedSteps).toBe(0);
      expect(modelCalls).toBe(0);
      expect(adapterCalls).toBe(0);

      const c4bAttemptAfter = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.dispatch_attempt WHERE company_id = $1 AND id = $2',
          [co.companyId, commit4b.result.dispatchAttemptId],
        )
      ).rows[0]!;
      expect(c4bAttemptAfter.status).toBe('UNKNOWN');

      const c4bIntentAfter = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.action_intent WHERE company_id = $1 AND id = $2',
          [co.companyId, prep4b.result.actionIntentId],
        )
      ).rows[0]!;
      expect(c4bIntentAfter.status).toBe('UNKNOWN');
    });

    // Block 3: Check 7 - Describe-only gateway excludes unverified model BEFORE cognitive/budget selection
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `s2-r3-desc-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Session 2 Round 3 Describe-Only Co',
        founderName: 'Founder Gao',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-s2-r3-3:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-desc-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Describe-Only Cognitive Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
          'strategy.select',
        ],
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `s2-r3-desc-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Describe-Only Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'desc-only', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `desc-only:${co.companyId}`],
      );

      const shaHex = (tag: string): string => createHash('sha256').update(tag).digest('hex');
      const expId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES ($1, $2, 'Describe-Only Holdout', 'COMPLETED', $3, 'ds://holdout', $4, $5, $6)`,
        [
          co.companyId,
          expId,
          shaHex('desc-proto'),
          shaHex('desc-holdout'),
          shaHex('desc-rubric'),
          co.founderPrincipalId,
        ],
      );

      await pool.query(
        `INSERT INTO opc.cognitive_strategy_profile (
           id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
           rag_config_json, capabilities_json, cost_profile_json,
           verification_tier, reasoning_effort, data_residency,
           quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
         ) VALUES (
           $1, $2, 'strat-cog-describe-only', 'cog-describe-only', 'T1', 'unverified-other-model', NULL,
           $3::jsonb, $4::jsonb, $5::jsonb,
           'deterministic', 'none', 'us-east-1',
           9200, 8800, 'ACTIVE', $6, $7
         )`,
        [
          randomUUID(),
          co.companyId,
          JSON.stringify({ topK: 4 }),
          JSON.stringify({
            allowedResidencies: ['us-east-1', 'local'],
            supportedModalities: ['text'],
            supportsStructuredOutput: true,
            supportsTools: true,
            supportsReasoningEffort: false,
            versionPinned: true,
          }),
          JSON.stringify({
            inferenceCostMicroUsd: '100',
            retrievalCostMicroUsd: '0',
            toolCostMicroUsd: '0',
            verificationCostMicroUsd: '0',
            reworkProbUpperBps: 0,
            reworkCostMicroUsd: '0',
            delayLossMicroUsd: '0',
            scarceQuotaOpportunityCostMicroUsd: '0',
            tailLatencyMs: 200,
          }),
          expId,
          co.founderPrincipalId,
        ],
      );

      const invokedModels: string[] = [];
      const describeOnlyGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'desc-only',
          modelId: 'verified-describe-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          invokedModels.push(req.model ?? '(unset)');
          const json = JSON.stringify({
            type: 'complete',
            summary: `Executed on ${req.model ?? 'default'}`,
            outputText: 'Verified describe-only fallback output',
          });
          yield { type: 'chunk', delta: json, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: json,
            usage: { inputTokens: 60, outputTokens: 30, costMicroUsd: nonNegativeMicroUsd(60n) },
            usageReported: true,
          };
        },
      };

      const profileCandidates: ExecutionProfileCandidate[] = [
        {
          profileId: 'unverified-cheap-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'unverified-other-model',
          providerId: 'desc-only',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode'],
          maxSensitivity: 'confidential',
          qualityScore: 98,
          expectedLatencyMs: 150,
          expectedModelCostMicroUsd: microUsd(100n),
        },
        {
          profileId: 'verified-describe-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'verified-describe-model',
          providerId: 'desc-only',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 300,
          expectedModelCostMicroUsd: microUsd(500n),
        },
      ];

      const rtDesc = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: describeOnlyGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates },
      });

      const tDesc = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        businessScope: 'cog-describe-only',
        idempotencyKey: `s2-r3-c7-task:${randomUUID()}`,
        title: 'Describe-Only Gateway Exclusion Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Run with describe-only gateway', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tDesc.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `s2-r3-c7-ready:${randomUUID()}`,
      });

      const descTick = await rtDesc.tick();
      expect(descTick.errors).toEqual([]);
      expect(descTick.executedSteps).toBe(1);
      expect(invokedModels).toEqual(['verified-describe-model']);

      const descDiag = (
        await pool.query<{ strategy_json: Record<string, unknown> }>(
          `SELECT strategy_json
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, tDesc.result.steps[0]!.stepId],
        )
      ).rows[0]!.strategy_json;
      expect(descDiag['cognitiveApplied']).toBe(false);
      expect(descDiag['executedModelId']).toBe('verified-describe-model');
    });
  }, 120_000);

  it('reserves multi-turn budget headroom so steps exceeding single-call estimate do not freeze funded envelopes while real overspend still freezes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(
        join(tempRoot, `budget-headroom-${randomUUID()}`),
      );
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Budget Headroom Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-headroom:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `headroom-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Headroom Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const fundedEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `headroom-funded-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Funded $1 Envelope',
        capMicroUsd: microUsd(1_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'headroom-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `headroom-gw:${co.companyId}`],
      );

      let turn = 0;
      const multiTurnGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'headroom-gw',
          modelId: 'headroom-t2',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          turn += 1;
          if (turn === 1) {
            const callJson = JSON.stringify({
              type: 'call_tool',
              toolName: 'text.dedupe_lines',
              args: { text: 'line1\nline2\nline1' },
            });
            yield { type: 'chunk', delta: callJson, index: 0 };
            yield {
              type: 'done',
              finishReason: 'stop',
              fullText: callJson,
              usage: {
                inputTokens: 1_200,
                outputTokens: 600,
                costMicroUsd: nonNegativeMicroUsd(12_000n),
              },
              usageReported: true,
            };
            return;
          }
          const doneJson = JSON.stringify({
            type: 'complete',
            summary: 'Multi-turn step finished without freezing envelope.',
            outputText: 'Final deliverable after tool call and second model iteration.',
          });
          yield { type: 'chunk', delta: doneJson, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: doneJson,
            usage: {
              inputTokens: 1_500,
              outputTokens: 900,
              costMicroUsd: nonNegativeMicroUsd(13_000n),
            },
            usageReported: true,
          };
        },
      };

      const headroomProfiles: ExecutionProfileCandidate[] = [
        {
          profileId: 'headroom-t2-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'headroom-t2',
          providerId: 'headroom-gw',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 92,
          expectedLatencyMs: 250,
          // Single-call estimate is $0.001, while actual 2-turn spend is $0.025 (25x).
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
      ];

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: multiTurnGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: headroomProfiles },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `headroom-task:${randomUUID()}`,
        title: 'Multi-Turn Budget Headroom Task',
        envelopeId: fundedEnv.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Multi-turn research step', executionTier: 'T2' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `headroom-task-ready:${randomUUID()}`,
      });

      const tickRes = await rt.tick();
      expect(tickRes.errors).toEqual([]);
      expect(tickRes.executedSteps).toBe(1);
      expect(turn).toBe(2);

      const stepRow = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, task.result.steps[0]!.stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).toBe('VERIFYING');

      const envRow = (
        await pool.query<{
          frozen: boolean;
          held: string;
          actual: string;
          free: string;
          net_overspend: string;
        }>(
          `SELECT frozen, held, actual, free, net_overspend
           FROM opc.envelope
           WHERE company_id = $1 AND id = $2`,
          [co.companyId, fundedEnv.result.envelopeId],
        )
      ).rows[0]!;
      expect(envRow.frozen).toBe(false);
      expect(envRow.held).toBe('0');
      expect(envRow.actual).toBe('25000');
      expect(envRow.free).toBe('975000');
      expect(envRow.net_overspend).toBe('0');

      const frozenEvents = await pool.query<{ c: string }>(
        `SELECT COUNT(*) AS c
         FROM opc.outbox_event
         WHERE company_id = $1
           AND event_type = 'budget.envelope_frozen'
           AND aggregate_id = $2`,
        [co.companyId, fundedEnv.result.envelopeId],
      );
      expect(Number(frozenEvents.rows[0]!.c)).toBe(0);

      // Verify real overspend on a tiny $0.005 envelope STILL freezes and records net_overspend.
      const tinyEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `headroom-tiny-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Tiny $0.005 Envelope',
        capMicroUsd: microUsd(5_000n),
      });
      const overspendGateway: ModelGatewayPort = {
        describe: multiTurnGateway.describe,
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          const doneJson = JSON.stringify({
            type: 'complete',
            summary: 'Overspent tiny envelope.',
            outputText: 'Overspend deliverable.',
          });
          yield { type: 'chunk', delta: doneJson, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: doneJson,
            usage: {
              inputTokens: 1_000,
              outputTokens: 500,
              costMicroUsd: nonNegativeMicroUsd(8_000n),
            },
            usageReported: true,
          };
        },
      };
      const rtOverspend = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: overspendGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: headroomProfiles },
      });
      const tinyTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `headroom-tiny-task:${randomUUID()}`,
        title: 'Tiny Envelope True Overspend Task',
        envelopeId: tinyEnv.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Overspending step', executionTier: 'T2' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: tinyTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `headroom-tiny-ready:${randomUUID()}`,
      });

      const tinyTick = await rtOverspend.tick();
      expect(tinyTick.errors).toEqual([]);
      expect(tinyTick.executedSteps).toBe(1);

      const tinyEnvRow = (
        await pool.query<{ frozen: boolean; actual: string; free: string; net_overspend: string }>(
          `SELECT frozen, actual, free, net_overspend
           FROM opc.envelope
           WHERE company_id = $1 AND id = $2`,
          [co.companyId, tinyEnv.result.envelopeId],
        )
      ).rows[0]!;
      expect(tinyEnvRow.frozen).toBe(true);
      expect(tinyEnvRow.actual).toBe('5000');
      expect(tinyEnvRow.free).toBe('0');
      expect(tinyEnvRow.net_overspend).toBe('3000');
    });
  }, 60_000);

  it('blocks steps whose cheapest eligible profile exceeds STEP_RESERVE_CAP_MICRO_USD (2_000_000) before claiming or reserving budget (F-001)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `f001-cap-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Cap Guard Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-f001:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f001-worker:${randomUUID()}`,
        kind: 'service',
        name: 'F001 Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const fundedEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f001-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Funded $5 Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'f001-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `f001-gw:${co.companyId}`],
      );

      let modelCallCount = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'f001-gw',
          modelId: 'expensive-t2-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          modelCallCount += 1;
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: JSON.stringify({
              type: 'complete',
              summary: 'unexpected',
              outputText: 'unexpected',
            }),
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const expensiveProfiles: ExecutionProfileCandidate[] = [
        {
          profileId: 'expensive-t2-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'expensive-t2-model',
          providerId: 'f001-gw',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 95,
          expectedLatencyMs: 300,
          expectedModelCostMicroUsd: microUsd(2_500_000n),
        },
      ];

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: expensiveProfiles },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f001-task:${randomUUID()}`,
        title: 'Expensive Profile Cap Task',
        envelopeId: fundedEnv.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Step above 2M cap', executionTier: 'T2' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `f001-ready:${randomUUID()}`,
      });

      const tickRes = await rt.tick();
      expect(tickRes.errors).toEqual([]);
      expect(tickRes.executedSteps).toBe(0);
      expect(modelCallCount).toBe(0);

      const stepId = task.result.steps[0]!.stepId;
      const stepRow = (
        await pool.query<{ status: string; blocked_reason: string | null }>(
          'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).toBe('READY');
      expect(stepRow.blocked_reason).not.toBeNull();

      const leaseCount = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.lease WHERE company_id = $1 AND step_id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(Number(leaseCount.c)).toBe(0);

      const reservationCount = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.reservation WHERE company_id = $1 AND step_id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(Number(reservationCount.c)).toBe(0);

      const envRow = (
        await pool.query<{
          frozen: boolean;
          held: string;
          actual: string;
          free: string;
          net_overspend: string;
        }>(
          `SELECT frozen, held, actual, free, net_overspend
           FROM opc.envelope
           WHERE company_id = $1 AND id = $2`,
          [co.companyId, fundedEnv.result.envelopeId],
        )
      ).rows[0]!;
      expect(envRow).toEqual({
        frozen: false,
        held: '0',
        actual: '0',
        free: '5000000',
        net_overspend: '0',
      });

      const diagRow = (
        await pool.query<{ blocked_code: string | null; blocked_next_action: string | null }>(
          `SELECT blocked_code, blocked_next_action
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(diagRow.blocked_code).toBe('STEP_RESERVE_CAP_EXCEEDED');
      expect(diagRow.blocked_next_action).toMatch(/2,?000,?000/);
      expect(diagRow.blocked_next_action).toMatch(/2,?500,?000/);
    });
  }, 60_000);

  it('blocks tool-requiring steps with BUDGET_INSUFFICIENT before reserving when tierMin <= free < capability-specific stepMin (F-002)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `f002-cap-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Tool Min Guard Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-f002:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f002-worker:${randomUUID()}`,
        kind: 'service',
        name: 'F002 Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const partialEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f002-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Partial 10k Envelope',
        capMicroUsd: microUsd(10_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'f002-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `f002-gw:${co.companyId}`],
      );

      let modelCallCount = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'f002-gw',
          modelId: 'cheap-text-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: false,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        listModels: () => [
          {
            providerId: 'f002-gw',
            modelId: 'cheap-text-model',
            supportsStreaming: true,
            supportsJsonMode: true,
            supportsToolCalls: false,
            maxContextTokens: 32_000,
            maxOutputTokens: 2_048,
          },
          {
            providerId: 'f002-gw',
            modelId: 'tool-capable-model',
            supportsStreaming: true,
            supportsJsonMode: true,
            supportsToolCalls: true,
            maxContextTokens: 32_000,
            maxOutputTokens: 2_048,
          },
        ],
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          modelCallCount += 1;
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: JSON.stringify({
              type: 'complete',
              summary: 'unexpected',
              outputText: 'unexpected',
            }),
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const mixedProfiles: ExecutionProfileCandidate[] = [
        {
          profileId: 'cheap-non-tool-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'cheap-text-model',
          providerId: 'f002-gw',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(1_000n),
        },
        {
          profileId: 'tool-capable-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'tool-capable-model',
          providerId: 'f002-gw',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 95,
          expectedLatencyMs: 300,
          expectedModelCostMicroUsd: microUsd(15_000n),
        },
      ];

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: mixedProfiles },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `f002-task:${randomUUID()}`,
        title: 'Tool Capability Minimum Exceeds Free Balance Task',
        envelopeId: partialEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Tool-requiring T2 step',
            executionTier: 'T2',
            capabilityRef: 'text.dedupe_lines',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `f002-ready:${randomUUID()}`,
      });

      const tickRes = await rt.tick();
      expect(tickRes.errors).toEqual([]);
      expect(tickRes.executedSteps).toBe(0);
      expect(modelCallCount).toBe(0);

      const stepId = task.result.steps[0]!.stepId;
      const stepRow = (
        await pool.query<{ status: string; blocked_reason: string | null }>(
          'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).toBe('READY');
      expect(stepRow.blocked_reason).toContain('BUDGET_INSUFFICIENT');

      const leaseCount = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.lease WHERE company_id = $1 AND step_id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(Number(leaseCount.c)).toBe(0);

      const reservationCount = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.reservation WHERE company_id = $1 AND step_id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(Number(reservationCount.c)).toBe(0);

      const envRow = (
        await pool.query<{
          frozen: boolean;
          held: string;
          actual: string;
          free: string;
          net_overspend: string;
        }>(
          `SELECT frozen, held, actual, free, net_overspend
           FROM opc.envelope
           WHERE company_id = $1 AND id = $2`,
          [co.companyId, partialEnv.result.envelopeId],
        )
      ).rows[0]!;
      expect(envRow).toEqual({
        frozen: false,
        held: '0',
        actual: '0',
        free: '10000',
        net_overspend: '0',
      });

      const diagRow = (
        await pool.query<{ blocked_code: string | null; blocked_next_action: string | null }>(
          `SELECT blocked_code, blocked_next_action
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(diagRow.blocked_code).toBe('BUDGET_INSUFFICIENT');
    });
  }, 60_000);

  it('paginates past a full page of cap-blocked steps and defers rejected candidates briefly without starving lower-priority runnable work (F-005)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `f005-starve-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      // Company A: holds 16 priority-100 T2 steps whose sole eligible profile exceeds STEP_RESERVE_CAP_MICRO_USD
      const coBlocked = await bootstrapCompany(pool, {
        companyName: 'Cap Page1 Blocker Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-f005-a:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: coBlocked.companyId,
        actorPrincipalId: coBlocked.founderPrincipalId,
        idempotencyKey: `f005-a-worker:${randomUUID()}`,
        kind: 'service',
        name: 'F005 Blocker Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const fundedEnv = await openEnvelope(bus, {
        companyId: coBlocked.companyId,
        actorPrincipalId: coBlocked.founderPrincipalId,
        idempotencyKey: `f005-a-env:${randomUUID()}`,
        accountId: coBlocked.budgetAccountId,
        label: 'Funded $5 Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'f005-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [coBlocked.companyId, randomUUID(), `f005-gw:${coBlocked.companyId}`],
      );

      // Company B: holds lower-priority runnable T0 steps behind Company A's 16 cap-blocked steps
      const coRunnable = await bootstrapCompany(pool, {
        companyName: 'Runnable Behind Page1 Co',
        founderName: 'Founder Chen',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-f005-b:${randomUUID()}`,
      });
      const workerB = await createPrincipal(bus, {
        companyId: coRunnable.companyId,
        actorPrincipalId: coRunnable.founderPrincipalId,
        idempotencyKey: `f005-b-worker:${randomUUID()}`,
        kind: 'service',
        name: 'F005 Runnable Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });

      let modelCallCount = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'f005-gw',
          modelId: 'expensive-t2-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          modelCallCount += 1;
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: JSON.stringify({
              type: 'complete',
              summary: 'unexpected',
              outputText: 'unexpected',
            }),
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const expensiveProfiles: ExecutionProfileCandidate[] = [
        {
          profileId: 't0-local',
          supportedTiers: ['T0'],
          modelId: null,
          providerId: null,
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['text.dedupe_lines'],
          maxSensitivity: 'restricted',
          qualityScore: 100,
          expectedLatencyMs: 10,
          expectedModelCostMicroUsd: microUsd(0n),
        },
        {
          profileId: 'expensive-t2-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'expensive-t2-model',
          providerId: 'f005-gw',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 95,
          expectedLatencyMs: 300,
          expectedModelCostMicroUsd: microUsd(2_500_000n),
        },
      ];

      // Default maxStepsPerTick = 4 -> scanLimit = max(4 * 4, 16) = 16
      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: expensiveProfiles },
      });

      const capBlockedStepIds: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        const capTask = await createTask(bus, {
          companyId: coBlocked.companyId,
          actorPrincipalId: coBlocked.founderPrincipalId,
          idempotencyKey: `f005-cap-task-${i}:${randomUUID()}`,
          title: `Cap-Blocked High Priority Task ${i}`,
          priority: 100,
          envelopeId: fundedEnv.result.envelopeId,
          steps: [
            {
              stepKey: 's1',
              title: `Expensive T2 step ${i}`,
              executionTier: 'T2',
            },
          ],
        });
        await transitionTask(bus, {
          companyId: coBlocked.companyId,
          actorPrincipalId: coBlocked.founderPrincipalId,
          taskId: capTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `f005-cap-ready-${i}:${randomUUID()}`,
        });
        capBlockedStepIds.push(capTask.result.steps[0]!.stepId);
      }

      const createRunnableT0Task = async (tag: string, text: string) => {
        const t = await createTask(bus, {
          companyId: coRunnable.companyId,
          actorPrincipalId: coRunnable.founderPrincipalId,
          idempotencyKey: `f005-runnable-task-${tag}:${randomUUID()}`,
          title: `Low-Priority Runnable T0 (${tag})`,
          priority: 10,
          steps: [
            {
              stepKey: 's1',
              title: `Dedupe lines (${tag})`,
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text },
              assignedPrincipalId: workerB.result.principalId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: coRunnable.companyId,
          actorPrincipalId: coRunnable.founderPrincipalId,
          taskId: t.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `f005-runnable-ready-${tag}:${randomUUID()}`,
        });
        return { taskId: t.result.taskId, stepId: t.result.steps[0]!.stepId };
      };

      const runnable1 = await createRunnableT0Task('tick1', 'alpha\nbeta\nalpha\n');

      // Tick 1: must paginate past all 16 cap-blocked priority-100 steps and execute runnable1
      const tick1BaseMs = Date.now();
      const tick1 = await rt.tick();
      expect(tick1.errors).toEqual([]);
      expect(tick1.executedSteps).toBe(1);
      expect(modelCallCount).toBe(0);

      const r1StepRow = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [coRunnable.companyId, runnable1.stepId],
        )
      ).rows[0]!;
      expect(r1StepRow.status).toBe('SUCCEEDED');
      const r1TaskRow = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
          [coRunnable.companyId, runnable1.taskId],
        )
      ).rows[0]!;
      expect(r1TaskRow.status).toBe('VERIFYING');

      const capStepsRes = await pool.query<{
        id: string;
        status: string;
        blocked_reason: string | null;
      }>(
        `SELECT id, status, blocked_reason
         FROM opc.step
         WHERE company_id = $1 AND id = ANY($2::uuid[])`,
        [coBlocked.companyId, capBlockedStepIds],
      );
      expect(capStepsRes.rows).toHaveLength(16);
      for (const row of capStepsRes.rows) {
        expect(row.status).toBe('READY');
        expect(row.blocked_reason).toContain('STEP_RESERVE_CAP_EXCEEDED');
      }

      const capLeaseCount = (
        await pool.query<{ c: string }>(
          `SELECT COUNT(*) AS c FROM opc.lease WHERE company_id = $1 AND step_id = ANY($2::uuid[])`,
          [coBlocked.companyId, capBlockedStepIds],
        )
      ).rows[0]!;
      expect(Number(capLeaseCount.c)).toBe(0);

      const capResvCount = (
        await pool.query<{ c: string }>(
          `SELECT COUNT(*) AS c FROM opc.reservation WHERE company_id = $1 AND step_id = ANY($2::uuid[])`,
          [coBlocked.companyId, capBlockedStepIds],
        )
      ).rows[0]!;
      expect(Number(capResvCount.c)).toBe(0);

      const capDiagRows = await pool.query<{ step_id: string; blocked_code: string | null }>(
        `SELECT DISTINCT ON (step_id) step_id, blocked_code
         FROM opc.step_execution_diagnostic
         WHERE company_id = $1 AND step_id = ANY($2::uuid[])
         ORDER BY step_id, created_at DESC`,
        [coBlocked.companyId, capBlockedStepIds],
      );
      expect(capDiagRows.rows).toHaveLength(16);
      for (const diag of capDiagRows.rows) {
        expect(diag.blocked_code).toBe('STEP_RESERVE_CAP_EXCEEDED');
      }

      const envAfterTick1 = (
        await pool.query<{
          frozen: boolean;
          held: string;
          actual: string;
          free: string;
          net_overspend: string;
        }>(
          `SELECT frozen, held, actual, free, net_overspend
           FROM opc.envelope
           WHERE company_id = $1 AND id = $2`,
          [coBlocked.companyId, fundedEnv.result.envelopeId],
        )
      ).rows[0]!;
      expect(envAfterTick1).toEqual({
        frozen: false,
        held: '0',
        actual: '0',
        free: '5000000',
        net_overspend: '0',
      });

      // Clear marker on the first blocked step to observe deferral vs post-TTL reconsideration
      const markerStepId = capBlockedStepIds[0]!;
      await pool.query(
        'UPDATE opc.step SET blocked_reason = NULL WHERE company_id = $1 AND id = $2',
        [coBlocked.companyId, markerStepId],
      );
      await pool.query(
        'DELETE FROM opc.step_execution_diagnostic WHERE company_id = $1 AND step_id = $2',
        [coBlocked.companyId, markerStepId],
      );

      // Tick 2 (within 15s deferral TTL): deferred blocked steps are skipped and runnable2 runs immediately
      const runnable2 = await createRunnableT0Task('tick2', 'one\ntwo\none\n');
      const tick2 = await rt.tick();
      expect(tick2.errors).toEqual([]);
      expect(tick2.executedSteps).toBe(1);
      expect(modelCallCount).toBe(0);

      const r2StepRow = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [coRunnable.companyId, runnable2.stepId],
        )
      ).rows[0]!;
      expect(r2StepRow.status).toBe('SUCCEEDED');

      const markerDuringDefer = (
        await pool.query<{ blocked_reason: string | null }>(
          'SELECT blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [coBlocked.companyId, markerStepId],
        )
      ).rows[0]!;
      expect(markerDuringDefer.blocked_reason).toBeNull();
      const markerDiagCountDuringDefer = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.step_execution_diagnostic WHERE company_id = $1 AND step_id = $2',
          [coBlocked.companyId, markerStepId],
        )
      ).rows[0]!;
      expect(Number(markerDiagCountDuringDefer.c)).toBe(0);

      // Tick 3 (after 15s deferral TTL expires): blocked steps are reconsidered AND runnable3 behind them still runs
      const runnable3 = await createRunnableT0Task('tick3', 'p\nq\np\n');
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => tick1BaseMs + 16_000);
      try {
        const tick3 = await rt.tick();
        expect(tick3.errors).toEqual([]);
        expect(tick3.executedSteps).toBe(1);
        expect(modelCallCount).toBe(0);
      } finally {
        nowSpy.mockRestore();
      }

      const r3StepRow = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [coRunnable.companyId, runnable3.stepId],
        )
      ).rows[0]!;
      expect(r3StepRow.status).toBe('SUCCEEDED');

      const markerAfterTtl = (
        await pool.query<{ blocked_reason: string | null }>(
          'SELECT blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [coBlocked.companyId, markerStepId],
        )
      ).rows[0]!;
      expect(markerAfterTtl.blocked_reason).toContain('STEP_RESERVE_CAP_EXCEEDED');
      const markerDiagAfterTtl = (
        await pool.query<{ blocked_code: string | null }>(
          `SELECT blocked_code
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [coBlocked.companyId, markerStepId],
        )
      ).rows[0]!;
      expect(markerDiagAfterTtl.blocked_code).toBe('STEP_RESERVE_CAP_EXCEEDED');
    });
  }, 60_000);

  it('persists candidate scan resume cursor across ticks when a cap-blocked backlog fills MAX_CANDIDATE_SCAN_PAGES * scanLimit even after deferrals expire (F-005)', async () => {
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(
          join(tempRoot, `f005-cross-tick-${randomUUID()}`),
        );
        const mcpGateway = new ManagedMcpGateway();

        // Company A: holds 256 priority-100 T2 steps whose sole eligible profile exceeds STEP_RESERVE_CAP_MICRO_USD
        const coBlocked = await bootstrapCompany(pool, {
          companyName: 'Cap Full-Scan Blocker Co',
          founderName: 'Founder Lin',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
          idempotencyKey: `boot-f005-cursor-a:${randomUUID()}`,
        });
        await createPrincipal(bus, {
          companyId: coBlocked.companyId,
          actorPrincipalId: coBlocked.founderPrincipalId,
          idempotencyKey: `f005-cursor-a-worker:${randomUUID()}`,
          kind: 'service',
          name: 'F005 Cursor Blocker Worker',
          permissions: [
            'org.request.route',
            'usage.settle',
            'action.reconcile',
            'step.claim',
            'step.result.submit',
            'view.query',
          ],
        });
        const fundedEnv = await openEnvelope(bus, {
          companyId: coBlocked.companyId,
          actorPrincipalId: coBlocked.founderPrincipalId,
          idempotencyKey: `f005-cursor-a-env:${randomUUID()}`,
          accountId: coBlocked.budgetAccountId,
          label: 'Funded $5 Envelope',
          capMicroUsd: microUsd(5_000_000n),
        });
        await pool.query(
          `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
           VALUES ($1, $2, 'f005-cursor-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
          [coBlocked.companyId, randomUUID(), `f005-cursor-gw:${coBlocked.companyId}`],
        );

        // Company B: holds runnable T0 steps (low-priority behind backlog, plus high-priority after wrap)
        const coRunnable = await bootstrapCompany(pool, {
          companyName: 'Runnable Behind Full-Scan Co',
          founderName: 'Founder Chen',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
          idempotencyKey: `boot-f005-cursor-b:${randomUUID()}`,
        });
        const workerB = await createPrincipal(bus, {
          companyId: coRunnable.companyId,
          actorPrincipalId: coRunnable.founderPrincipalId,
          idempotencyKey: `f005-cursor-b-worker:${randomUUID()}`,
          kind: 'service',
          name: 'F005 Cursor Runnable Worker',
          permissions: [
            'org.request.route',
            'usage.settle',
            'action.reconcile',
            'step.claim',
            'step.result.submit',
            'view.query',
          ],
        });

        let modelCallCount = 0;
        const modelGateway: ModelGatewayPort = {
          describe: () => ({
            providerId: 'f005-cursor-gw',
            modelId: 'expensive-t2-model',
            supportsStreaming: true,
            supportsJsonMode: true,
            supportsToolCalls: true,
            maxContextTokens: 32_000,
            maxOutputTokens: 2_048,
          }),
          async *invokeStream(): AsyncIterable<ModelStreamEvent> {
            modelCallCount += 1;
            yield {
              type: 'done',
              finishReason: 'stop',
              fullText: JSON.stringify({
                type: 'complete',
                summary: 'unexpected',
                outputText: 'unexpected',
              }),
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                costMicroUsd: nonNegativeMicroUsd(100n),
              },
              usageReported: true,
            };
          },
        };

        const profiles: ExecutionProfileCandidate[] = [
          {
            profileId: 't0-local',
            supportedTiers: ['T0'],
            modelId: null,
            providerId: null,
            dataRegions: ['us-east-1', 'local'],
            capabilities: ['text.dedupe_lines'],
            maxSensitivity: 'restricted',
            qualityScore: 100,
            expectedLatencyMs: 10,
            expectedModelCostMicroUsd: microUsd(0n),
          },
          {
            profileId: 'expensive-t2-profile',
            supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
            modelId: 'expensive-t2-model',
            providerId: 'f005-cursor-gw',
            dataRegions: ['us-east-1', 'local'],
            capabilities: ['streaming', 'json_mode', 'tool_calls'],
            maxSensitivity: 'confidential',
            qualityScore: 95,
            expectedLatencyMs: 300,
            expectedModelCostMicroUsd: microUsd(2_500_000n),
          },
        ];

        // Production scanLimit = Math.max(maxStepsPerTick * 4, 16) = 16 when maxStepsPerTick = 1;
        // MAX_CANDIDATE_SCAN_PAGES (16) * scanLimit (16) = 256 rows per tick.
        const rt = new OpcServerBackgroundRuntime({
          pool,
          bus,
          artifactStore,
          modelGateway,
          mcpGateway,
          options: {
            enabled: true,
            autoStart: false,
            maxStepsPerTick: 1,
            // Explicitly disable cross-tenant fair interleaving here so this legacy pagination
            // fixture verifies raw 256-row cross-tick #candidateScanResumeCursor persistence
            // (under default enableMultiTenantFairness=true, coRunnable runs immediately on Page 1).
            enableMultiTenantFairness: false,
            profileCandidates: profiles,
          },
        });

        // Seed 256 priority-100 cap-blocked T2 steps in a single task so seeding completes rapidly
        const blockedSteps = Array.from({ length: 256 }, (_, i) => ({
          stepKey: `cap_${i}`,
          title: `Cap-blocked T2 step ${i}`,
          executionTier: 'T2' as const,
        }));
        const capBacklogTask = await createTask(bus, {
          companyId: coBlocked.companyId,
          actorPrincipalId: coBlocked.founderPrincipalId,
          idempotencyKey: `f005-cursor-cap-task:${randomUUID()}`,
          title: 'Cap-Blocked 256-Step Backlog',
          priority: 100,
          envelopeId: fundedEnv.result.envelopeId,
          steps: blockedSteps,
        });
        await transitionTask(bus, {
          companyId: coBlocked.companyId,
          actorPrincipalId: coBlocked.founderPrincipalId,
          taskId: capBacklogTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `f005-cursor-cap-ready:${randomUUID()}`,
        });

        const createRunnableT0Task = async (tag: string, priority: number, text: string) => {
          const t = await createTask(bus, {
            companyId: coRunnable.companyId,
            actorPrincipalId: coRunnable.founderPrincipalId,
            idempotencyKey: `f005-cursor-runnable-task-${tag}:${randomUUID()}`,
            title: `Runnable T0 (${tag})`,
            priority,
            steps: [
              {
                stepKey: 's1',
                title: `Dedupe lines (${tag})`,
                executionTier: 'T0',
                capabilityRef: 'text.dedupe_lines',
                input: { text },
                assignedPrincipalId: workerB.result.principalId,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: coRunnable.companyId,
            actorPrincipalId: coRunnable.founderPrincipalId,
            taskId: t.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: `f005-cursor-runnable-ready-${tag}:${randomUUID()}`,
          });
          return { taskId: t.result.taskId, stepId: t.result.steps[0]!.stepId };
        };

        const runnableLow = await createRunnableT0Task('low-behind-256', 10, 'a\nb\na\n');

        let fakeNowMs = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => fakeNowMs);

        // Tick 1: all 16 pages (256 rows) are consumed by Company A's cap-blocked backlog
        const tick1 = await rt.tick();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(0);
        expect(modelCallCount).toBe(0);

        const lowAfterTick1 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [coRunnable.companyId, runnableLow.stepId],
          )
        ).rows[0]!;
        expect(lowAfterTick1.status).toBe('READY');

        // Advance past PREFLIGHT_DEFER_MS (15_000ms) so ALL 256 deferrals expire before Tick 2
        fakeNowMs += 20_000;

        // Tick 2: must resume from persisted #candidateScanResumeCursor past all 256 cap-blocked rows
        const tick2 = await rt.tick();
        expect(tick2.errors).toEqual([]);
        expect(tick2.executedSteps).toBe(1);
        expect(modelCallCount).toBe(0);

        const lowStepAfterTick2 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [coRunnable.companyId, runnableLow.stepId],
          )
        ).rows[0]!;
        expect(lowStepAfterTick2.status).toBe('SUCCEEDED');
        const lowTaskAfterTick2 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
            [coRunnable.companyId, runnableLow.taskId],
          )
        ).rows[0]!;
        expect(lowTaskAfterTick2.status).toBe('VERIFYING');

        // Tick 3: cursor wrapped/reset cleanly to the start, so a new priority-200 step runs immediately
        const runnableHigh = await createRunnableT0Task('high-after-wrap', 200, 'x\ny\nx\n');
        const tick3 = await rt.tick();
        expect(tick3.errors).toEqual([]);
        expect(tick3.executedSteps).toBe(1);
        expect(modelCallCount).toBe(0);

        const highStepAfterTick3 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [coRunnable.companyId, runnableHigh.stepId],
          )
        ).rows[0]!;
        expect(highStepAfterTick3.status).toBe('SUCCEEDED');
        const highTaskAfterTick3 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
            [coRunnable.companyId, runnableHigh.taskId],
          )
        ).rows[0]!;
        expect(highTaskAfterTick3.status).toBe('VERIFYING');

        // Tick 4: only the 256 cap-blocked rows remain READY, filling all 16 pages again
        const tick4 = await rt.tick();
        expect(tick4.errors).toEqual([]);
        expect(tick4.executedSteps).toBe(0);
        expect(modelCallCount).toBe(0);

        // Advance past PREFLIGHT_DEFER_MS again so Tick 5 has empty tail after cursor and must wrap in-tick
        fakeNowMs += 20_000;
        const runnableWrapHigh = await createRunnableT0Task('wrap-from-tail', 200, 'm\nn\nm\n');
        const tick5 = await rt.tick();
        expect(tick5.errors).toEqual([]);
        expect(tick5.executedSteps).toBe(1);
        expect(modelCallCount).toBe(0);

        const wrapStepAfterTick5 = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [coRunnable.companyId, runnableWrapHigh.stepId],
          )
        ).rows[0]!;
        expect(wrapStepAfterTick5.status).toBe('SUCCEEDED');
      });
    } finally {
      vi.restoreAllMocks();
    }
  }, 60_000);

  it('bounds resumed-step cognitive and static profile selection to freshReservationMicroUsd rather than cumulative settled+reserved budget (Audit 1 F-001)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(
        join(tempRoot, `audit1-f001-resume-${randomUUID()}`),
      );
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Audit1 F001 Resume Budget Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-a1-f001:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f001-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Audit1 F001 Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
          'strategy.select',
        ],
      });
      // Cap at 5_150_000 so after Attempt 1 settles 150_000, free balance before Attempt 2 is 5_000_000.
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f001-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Resume $5 Free Envelope',
        capMicroUsd: microUsd(5_150_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'a1-f001-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `a1-f001-gw:${co.companyId}`],
      );

      let callTurn = 0;
      const attempt1Models: string[] = [];
      const attempt2Models: string[] = [];
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'a1-f001-gw',
          modelId: 'cheap-fallback-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 64_000,
          maxOutputTokens: 4_096,
        }),
        listModels: () => [
          {
            providerId: 'a1-f001-gw',
            modelId: 'cheap-fallback-model',
            supportsStreaming: true,
            supportsJsonMode: true,
            supportsToolCalls: true,
            maxContextTokens: 64_000,
            maxOutputTokens: 4_096,
          },
          {
            providerId: 'a1-f001-gw',
            modelId: 'expensive-cognitive-model',
            supportsStreaming: true,
            supportsJsonMode: true,
            supportsToolCalls: true,
            maxContextTokens: 64_000,
            maxOutputTokens: 4_096,
          },
        ],
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          callTurn += 1;
          if (callTurn === 1) {
            attempt1Models.push(req.model ?? '(unset)');
            const askJson = JSON.stringify({
              type: 'ask_user',
              question: 'Confirm target format?',
              rationale: 'Need clarification before final synthesis.',
              options: ['Brief'],
              resumeHint: 'Resume after answer.',
            });
            yield { type: 'chunk', delta: askJson, index: 0 };
            yield {
              type: 'done',
              finishReason: 'stop',
              fullText: askJson,
              usage: {
                inputTokens: 1_000,
                outputTokens: 500,
                costMicroUsd: nonNegativeMicroUsd(150_000n),
              },
              usageReported: true,
            };
            return;
          }
          attempt2Models.push(req.model ?? '(unset)');
          const doneJson = JSON.stringify({
            type: 'complete',
            summary: 'Completed on cheaper fallback within fresh reservation hold.',
            outputText: 'Resumed deliverable output.',
          });
          yield { type: 'chunk', delta: doneJson, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: doneJson,
            usage: {
              inputTokens: 800,
              outputTokens: 400,
              costMicroUsd: nonNegativeMicroUsd(100_000n),
            },
            usageReported: true,
          };
        },
      };

      const profiles: ExecutionProfileCandidate[] = [
        {
          profileId: 'cheap-fallback-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'cheap-fallback-model',
          providerId: 'a1-f001-gw',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 85,
          expectedLatencyMs: 250,
          // 150_000 * 15 = 2_250_000 -> fresh hold caps at STEP_RESERVE_CAP_MICRO_USD (2_000_000).
          // With 150_000 already settled, cumulative remainingBudgetMicroUsd is 2_150_000 > 2_100_000!
          expectedModelCostMicroUsd: microUsd(150_000n),
        },
        {
          profileId: 'expensive-cognitive-profile',
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          modelId: 'expensive-cognitive-model',
          providerId: 'a1-f001-gw',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 98,
          expectedLatencyMs: 150,
          expectedModelCostMicroUsd: microUsd(2_100_000n),
        },
      ];

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false, profileCandidates: profiles },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        businessScope: 'cog-resume-budget',
        idempotencyKey: `a1-f001-task:${randomUUID()}`,
        title: 'Resumed Step Cognitive Budget Bound Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Resumable T2 step', executionTier: 'T2' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `a1-f001-ready:${randomUUID()}`,
      });
      const stepId = task.result.steps[0]!.stepId;

      // Attempt 1 settles 150_000 and parks on clarification wait (leaving 5_000_000 free)
      const tick1 = await rt.tick();
      expect(tick1.errors).toEqual([]);
      expect(tick1.executedSteps).toBe(1);
      expect(attempt1Models).toEqual(['cheap-fallback-model']);

      const clarRow = (
        await pool.query<{ id: string }>(
          `SELECT id FROM opc.clarification_request WHERE company_id = $1 AND step_id = $2 LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      await answerClarificationRequest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f001-clar-ans:${randomUUID()}`,
        clarificationId: clarRow.id,
        answerText: 'Brief summary format',
      });
      await wakeDueWaits(pool, co.companyId);

      const stepBeforeResume = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepBeforeResume.status).toBe('READY_TO_RESUME');

      // Activate cognitive strategy preferring expensive-cognitive-model (2_100_000 > fresh hold 2_000_000)
      const shaHex = (tag: string): string => createHash('sha256').update(tag).digest('hex');
      const expId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES ($1, $2, 'Audit1 F001 Holdout', 'COMPLETED', $3, 'ds://holdout', $4, $5, $6)`,
        [
          co.companyId,
          expId,
          shaHex('a1-f001-proto'),
          shaHex('a1-f001-holdout'),
          shaHex('a1-f001-rubric'),
          co.founderPrincipalId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.cognitive_strategy_profile (
           id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
           rag_config_json, capabilities_json, cost_profile_json,
           verification_tier, reasoning_effort, data_residency,
           quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
         ) VALUES (
           $1, $2, 'strat-expensive-2100k', 'cog-resume-budget', 'T2', 'expensive-cognitive-model', NULL,
           $3::jsonb, $4::jsonb, $5::jsonb,
           'deterministic', 'none', 'us-east-1',
           9500, 9200, 'ACTIVE', $6, $7
         )`,
        [
          randomUUID(),
          co.companyId,
          JSON.stringify({ topK: 4 }),
          JSON.stringify({
            allowedResidencies: ['us-east-1', 'local'],
            supportedModalities: ['text'],
            supportsStructuredOutput: true,
            supportsTools: true,
            supportsReasoningEffort: false,
            versionPinned: true,
          }),
          JSON.stringify({
            inferenceCostMicroUsd: '2100000',
            retrievalCostMicroUsd: '0',
            toolCostMicroUsd: '0',
            verificationCostMicroUsd: '0',
            reworkProbUpperBps: 0,
            reworkCostMicroUsd: '0',
            delayLossMicroUsd: '0',
            scarceQuotaOpportunityCostMicroUsd: '0',
            tailLatencyMs: 150,
          }),
          expId,
          co.founderPrincipalId,
        ],
      );

      // Tick 2: Resumed step MUST select cheap-fallback-model (NEVER expensive-cognitive-model) and NOT freeze envelope
      const tick2 = await rt.tick();
      expect(tick2.errors).toEqual([]);
      expect(tick2.executedSteps).toBe(1);
      expect(attempt2Models).toEqual(['cheap-fallback-model']);
      expect(attempt2Models).not.toContain('expensive-cognitive-model');

      const stepAfterResume = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepAfterResume.status).toBe('VERIFYING');

      const diagAfterResume = (
        await pool.query<{ strategy_json: Record<string, unknown> }>(
          `SELECT strategy_json
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!.strategy_json;
      expect(diagAfterResume['cognitiveApplied']).toBe(false);
      expect(diagAfterResume['executedModelId']).toBe('cheap-fallback-model');

      const envAfterResume = (
        await pool.query<{
          frozen: boolean;
          held: string;
          actual: string;
          free: string;
          net_overspend: string;
        }>(
          `SELECT frozen, held, actual, free, net_overspend
           FROM opc.envelope
           WHERE company_id = $1 AND id = $2`,
          [co.companyId, env.result.envelopeId],
        )
      ).rows[0]!;
      expect(envAfterResume).toEqual({
        frozen: false,
        held: '0',
        actual: '250000',
        free: '4900000',
        net_overspend: '0',
      });
    });
  }, 60_000);

  it('rejects tool-requiring non-T0 steps with NO_FEASIBLE_PROFILE before reserving or claiming when live catalog only has json_mode-only models (Audit 1 F-002)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(
        join(tempRoot, `audit1-f002-no-tools-${randomUUID()}`),
      );
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Audit1 F002 No Tools Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-a1-f002:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f002-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Audit1 F002 Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const fundedEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f002-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Funded $5 Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'a1-f002-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `a1-f002-gw:${co.companyId}`],
      );

      let modelCallCount = 0;
      const jsonOnlyGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'a1-f002-gw',
          modelId: 'json-only-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: false,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        listModels: () => [
          {
            providerId: 'a1-f002-gw',
            modelId: 'json-only-model',
            supportsStreaming: true,
            supportsJsonMode: true,
            supportsToolCalls: false,
            maxContextTokens: 32_000,
            maxOutputTokens: 2_048,
          },
        ],
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          modelCallCount += 1;
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: JSON.stringify({
              type: 'complete',
              summary: 'unexpected',
              outputText: 'unexpected',
            }),
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: jsonOnlyGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f002-task:${randomUUID()}`,
        title: 'Tool-Requiring Step Without Tool-Capable Model',
        envelopeId: fundedEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Non-T0 step requiring registered MCP tool',
            executionTier: 'T2',
            capabilityRef: 'text.dedupe_lines',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `a1-f002-ready:${randomUUID()}`,
      });
      const stepId = task.result.steps[0]!.stepId;

      const tickRes = await rt.tick();
      expect(tickRes.errors).toEqual([]);
      expect(tickRes.executedSteps).toBe(0);
      expect(modelCallCount).toBe(0);

      const stepRow = (
        await pool.query<{ status: string; retry_count: number; blocked_reason: string | null }>(
          'SELECT status, retry_count, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).toBe('READY');
      expect(stepRow.retry_count).toBe(0);
      expect(stepRow.blocked_reason).toContain('NO_FEASIBLE_PROFILE');

      const leaseCount = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.lease WHERE company_id = $1 AND step_id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(Number(leaseCount.c)).toBe(0);

      const reservationCount = (
        await pool.query<{ c: string }>(
          'SELECT COUNT(*) AS c FROM opc.reservation WHERE company_id = $1 AND step_id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(Number(reservationCount.c)).toBe(0);

      const envRow = (
        await pool.query<{
          frozen: boolean;
          held: string;
          actual: string;
          free: string;
          net_overspend: string;
        }>(
          `SELECT frozen, held, actual, free, net_overspend
           FROM opc.envelope
           WHERE company_id = $1 AND id = $2`,
          [co.companyId, fundedEnv.result.envelopeId],
        )
      ).rows[0]!;
      expect(envRow).toEqual({
        frozen: false,
        held: '0',
        actual: '0',
        free: '5000000',
        net_overspend: '0',
      });

      const diagRow = (
        await pool.query<{ blocked_code: string | null; blocked_next_action: string | null }>(
          `SELECT blocked_code, blocked_next_action
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(diagRow.blocked_code).toBe('NO_FEASIBLE_PROFILE');
      expect(diagRow.blocked_next_action).toContain('tool_calls');
    });
  }, 60_000);

  it('excludes same-tick preflight-deferred steps on subsequent pages after in-tick cursor wrap (Audit 1 F-003)', async () => {
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(
          join(tempRoot, `audit1-f003-defer-wrap-${randomUUID()}`),
        );
        const mcpGateway = new ManagedMcpGateway();
        const listToolsSpy = vi.spyOn(mcpGateway, 'listTools');

        const co = await bootstrapCompany(pool, {
          companyName: 'Audit1 F003 Same-Tick Defer Wrap Co',
          founderName: 'Founder Lin',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
          idempotencyKey: `boot-a1-f003:${randomUUID()}`,
        });
        await createPrincipal(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `a1-f003-worker:${randomUUID()}`,
          kind: 'service',
          name: 'Audit1 F003 Worker',
          permissions: [
            'org.request.route',
            'usage.settle',
            'action.reconcile',
            'step.claim',
            'step.result.submit',
            'view.query',
          ],
        });
        const fundedEnv = await openEnvelope(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `a1-f003-env:${randomUUID()}`,
          accountId: co.budgetAccountId,
          label: 'Funded $5 Envelope',
          capMicroUsd: microUsd(5_000_000n),
        });
        await pool.query(
          `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
           VALUES ($1, $2, 'a1-f003-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
          [co.companyId, randomUUID(), `a1-f003-gw:${co.companyId}`],
        );

        const modelGateway: ModelGatewayPort = {
          describe: () => ({
            providerId: 'a1-f003-gw',
            modelId: 'expensive-t2-model',
            supportsStreaming: true,
            supportsJsonMode: true,
            supportsToolCalls: true,
            maxContextTokens: 32_000,
            maxOutputTokens: 2_048,
          }),
          async *invokeStream(): AsyncIterable<ModelStreamEvent> {
            yield {
              type: 'done',
              finishReason: 'stop',
              fullText: JSON.stringify({
                type: 'complete',
                summary: 'unexpected',
                outputText: 'unexpected',
              }),
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                costMicroUsd: nonNegativeMicroUsd(100n),
              },
              usageReported: true,
            };
          },
        };

        const profiles: ExecutionProfileCandidate[] = [
          {
            profileId: 'expensive-t2-profile',
            supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
            modelId: 'expensive-t2-model',
            providerId: 'a1-f003-gw',
            dataRegions: ['us-east-1', 'local'],
            capabilities: ['streaming', 'json_mode', 'tool_calls'],
            maxSensitivity: 'confidential',
            qualityScore: 95,
            expectedLatencyMs: 300,
            expectedModelCostMicroUsd: microUsd(2_500_000n),
          },
        ];

        // maxStepsPerTick = 1 -> scanLimit = 16; 20 steps forces page 1 (16), page 2 (4 < 16 -> wrap cursor to null), page 3.
        const rt = new OpcServerBackgroundRuntime({
          pool,
          bus,
          artifactStore,
          modelGateway,
          mcpGateway,
          options: { enabled: true, autoStart: false, maxStepsPerTick: 1, profileCandidates: profiles },
        });

        const blockedSteps = Array.from({ length: 20 }, (_, i) => ({
          stepKey: `cap_${i}`,
          title: `Cap-blocked T2 step ${i}`,
          executionTier: 'T2' as const,
        }));
        const task = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `a1-f003-task:${randomUUID()}`,
          title: 'Twenty Cap-Blocked Steps Wrap Test',
          priority: 100,
          envelopeId: fundedEnv.result.envelopeId,
          steps: blockedSteps,
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: task.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `a1-f003-ready:${randomUUID()}`,
        });

        const tickRes = await rt.tick();
        expect(tickRes.errors).toEqual([]);
        expect(tickRes.executedSteps).toBe(0);
        // Each of the 20 steps must be evaluated exactly ONCE (page 3 after wrap must exclude all 20 deferred steps)
        expect(listToolsSpy).toHaveBeenCalledTimes(20);
      });
    } finally {
      vi.restoreAllMocks();
    }
  }, 60_000);

  it('drains in-flight media.process_files heartbeat renewal and propagates lease loss instead of returning tool success (Audit 1 F-004)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(
        join(tempRoot, `audit1-f004-media-hb-${randomUUID()}`),
      );
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Audit1 F004 Media Heartbeat Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-a1-f004:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f004-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Audit1 F004 Worker',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f004-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Media Heartbeat $5 Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'a1-f004-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `a1-f004-gw:${co.companyId}`],
      );

      let modelCallCount = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'a1-f004-gw',
          modelId: 'media-test-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          modelCallCount += 1;
          const sawToolResult = req.messages.some((m) => m.role === 'tool');
          const payload = sawToolResult
            ? JSON.stringify({
                type: 'complete',
                summary: 'Media processing completed.',
                outputText: 'Media done.',
              })
            : JSON.stringify({
                type: 'call_tool',
                toolName: 'media.process_files',
                args: { command: ['echo', 'ok'], outputFiles: [] },
              });
          yield { type: 'chunk', delta: payload, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: payload,
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      let resolveHbStarted!: () => void;
      const hbStartedPromise = new Promise<void>((resolve) => {
        resolveHbStarted = resolve;
      });
      let failNextMediaHb = true;

      const sandboxRunner: SandboxRunnerPort = {
        async run(req) {
          if (failNextMediaHb) {
            await hbStartedPromise;
          }
          return {
            runId: req.runId,
            exitCode: 0,
            stdout: 'ok',
            stderr: '',
            timedOut: false,
            durationMs: 5,
            outputs: {},
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        sandboxRunner,
        options: { enabled: true, autoStart: false },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `a1-f004-task:${randomUUID()}`,
        title: 'Media Heartbeat Failure Drain Task',
        envelopeId: env.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Run media tool with failing heartbeat', executionTier: 'T2' }],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `a1-f004-ready:${randomUUID()}`,
      });
      const stepId = task.result.steps[0]!.stepId;

      const origSetTimeout = globalThis.setTimeout;
      const origExecute = bus.execute.bind(bus);
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        const adjustedDelay = failNextMediaHb && delay === 30_000 ? 10 : delay;
        return origSetTimeout(fn, adjustedDelay, ...args);
      }) as typeof setTimeout);
      const executeSpy = vi.spyOn(bus, 'execute').mockImplementation(async (cmd) => {
        if (failNextMediaHb && cmd.idempotencyKey?.startsWith('media-hb:')) {
          resolveHbStarted();
          await new Promise<void>((resolve) => origSetTimeout(resolve, 60));
          throw new OpcError('FENCING_EPOCH_STALE', 'SYNTHETIC_MEDIA_HEARTBEAT_DRAIN_FAILURE', {
            syntheticMediaHeartbeatLoss: true,
          });
        }
        return await origExecute(cmd);
      });

      try {
        const tick1 = await rt.tick();
        expect(tick1.executedSteps).toBe(0);
        expect(tick1.errors.length).toBe(1);
        expect(tick1.errors[0]).toContain('SYNTHETIC_MEDIA_HEARTBEAT_DRAIN_FAILURE');
        expect(modelCallCount).toBe(1);

        const stepAfterFail = (
          await pool.query<{ status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [co.companyId, stepId],
          )
        ).rows[0]!;
        expect(stepAfterFail.status).not.toBe('SUCCEEDED');
        expect(stepAfterFail.status).not.toBe('VERIFYING');

        const diagRow = (
          await pool.query<{ blocked_code: string | null; blocked_next_action: string | null }>(
            `SELECT blocked_code, blocked_next_action
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [co.companyId, stepId],
          )
        ).rows[0]!;
        expect(diagRow.blocked_code).toBe('FENCING_EPOCH_STALE');
        expect(diagRow.blocked_next_action).toContain('SYNTHETIC_MEDIA_HEARTBEAT_DRAIN_FAILURE');
      } finally {
        timeoutSpy.mockRestore();
        executeSpy.mockRestore();
      }

      // Pause the failed first task so follow-up ticks isolate new media.process_files steps,
      // and run 3 subsequent media.process_files steps (> MAX_CONCURRENT_MEDIA_RUNS = 2) to prove #activeMediaRuns released.
      await pool.query(
        'UPDATE opc.task SET paused = true WHERE company_id = $1 AND id = $2',
        [co.companyId, task.result.taskId],
      );
      failNextMediaHb = false;
      for (let i = 0; i < 3; i += 1) {
        const followTask = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `a1-f004-followup-${i}:${randomUUID()}`,
          title: `Follow-up Media Step ${i}`,
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: `Media followup ${i}`, executionTier: 'T2' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: followTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `a1-f004-followup-ready-${i}:${randomUUID()}`,
        });
        const followTick = await rt.tick();
        expect(followTick.errors).toEqual([]);
        expect(followTick.executedSteps).toBe(1);
      }
    });
  }, 60_000);

  it('HR manifest runtime tool enforcement: hides unauthorized tools from prompt catalog and deterministically blocks unauthorized call_tool with FORBIDDEN without executing the tool', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `manifest-enforce-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Manifest Tool Enforcement Co',
        founderName: 'Founder Guard',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-manifest-enf:${randomUUID()}`,
      });

      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `svc-manifest-enf:${randomUUID()}`,
        kind: 'service',
        name: 'Governance Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
          'agent.lifecycle.manage',
        ],
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `human-manifest-enf:${randomUUID()}`,
        kind: 'human',
        name: 'Approver Human',
        permissions: [
          'view.query',
          'org.request.route',
          'agent.lifecycle.manage',
          'step.claim',
          'step.result.submit',
        ],
      });

      const opsOrg = await createOrganization(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `org-manifest-enf:${randomUUID()}`,
        parentOrgId: co.rootOrgId,
        name: '文本清洗部',
        mandate: '只负责行去重处理，禁止调用未授权统计工具',
      });

      const bp = await proposeBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `bp-manifest-enf:${randomUUID()}`,
        blueprintKey: 'dedupe-only-agent-bp',
        homeOrgId: opsOrg.result.id,
        roleRef: 'ops.dedupe_only',
        missionRef: '仅允许执行 text.dedupe_lines',
        gapRationale: '严格最小权限执行体',
        costComparison: '低成本自动化清洗',
        requestedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        allowedOperations: ['text.dedupe_lines'],
        touchedDomains: ['text_ops'],
      });
      await reviewBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `bp-rev-manifest-enf:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: bp.result.stateVersion,
      });
      const manifest = await compileManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-manifest-enf:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        authorizedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        trialBudgetCapMicroUsd: microUsd(5_000_000n),
      });
      await evaluateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `man-eval-manifest-enf:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: manifest.result.stateVersion,
        rubricRef: 'eval:dedupe-only-pass',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-manifest-enf:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Manifest Enforcement Operating Envelope',
        capMicroUsd: microUsd(10_000_000n),
      });
      const trial = await startManifestTrial(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-trial-manifest-enf:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        agentName: '受限去重专员 Agent',
        parentEnvelopeId: env.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(3_000_000n),
      });
      const trialStateVersion = (
        await pool.query<{ state_version: number }>(
          'SELECT state_version FROM opc.agent_manifest_version WHERE id = $1',
          [manifest.result.manifestId],
        )
      ).rows[0]!.state_version;
      const activated = await activateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `man-act-manifest-enf:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        expectedStateVersion: Number(trialStateVersion),
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      const hrAgentPrincipalId =
        activated.result.activatedAgentPrincipalIds[0] ?? trial.result.agentPrincipalId;

      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'manifest-enf-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `manifest-enf-gw:${co.companyId}`],
      );

      const baseMcpGateway = new ManagedMcpGateway();
      let wordCountExecuted = 0;
      const mcpGateway: McpGatewayPort = {
        listTools: async () => [
          ...(await baseMcpGateway.listTools()),
          {
            name: 'text.word_count',
            description: 'Counts words in plain text.',
            inputSchema: {
              type: 'object',
              required: ['text'],
              properties: { text: { type: 'string' } },
              additionalProperties: false,
            },
            riskTier: 'T0',
            idempotent: true,
          },
        ],
        callTool: async (req, signal) => {
          if (req.toolName === 'text.word_count') {
            wordCountExecuted += 1;
            const raw = typeof req.arguments['text'] === 'string' ? req.arguments['text'] : '';
            return {
              callId: req.callId,
              toolName: req.toolName,
              isError: false,
              output: { words: raw.trim().length > 0 ? raw.trim().split(/\s+/).length : 0 },
              durationMs: 1,
              costMicroUsd: nonNegativeMicroUsd(0n),
            };
          }
          return await baseMcpGateway.callTool(req, signal);
        },
      };

      const capturedContractMessages: string[] = [];
      let turn = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'manifest-enf-gw',
          modelId: 'manifest-enf-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          turn += 1;
          capturedContractMessages.push(req.messages[1]?.content ?? '');
          const payload =
            turn === 1
              ? JSON.stringify({
                  type: 'call_tool',
                  toolName: 'text.dedupe_lines',
                  args: { text: 'alpha\nbeta\nalpha\n' },
                })
              : JSON.stringify({
                  type: 'call_tool',
                  toolName: 'text.word_count',
                  args: { text: 'one two three' },
                });
          yield { type: 'chunk', delta: payload, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: payload,
            usage: {
              inputTokens: 120,
              outputTokens: 40,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-manifest-enf:${randomUUID()}`,
        title: 'Manifest Runtime Tool Boundary Test',
        goal: 'Test deterministic manifest tool filtering and runtime FORBIDDEN enforcement',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Run authorized dedupe then attempt unauthorized word_count',
            executionTier: 'T2',
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-manifest-enf:${randomUUID()}`,
      });
      const stepId = task.result.steps[0]!.stepId;

      const tick = await rt.tick();

      // Turn 1 (text.dedupe_lines) succeeded; Turn 2 (text.word_count) was deterministically blocked with FORBIDDEN
      expect(turn).toBe(2);
      expect(wordCountExecuted).toBe(0);
      expect(tick.executedSteps).toBe(0);
      expect(tick.errors).toHaveLength(1);
      expect(tick.errors[0]).toContain(
        'Tool "text.word_count" is not permitted by assigned agent manifest',
      );

      // Prompt catalog MUST show authorized text.dedupe_lines and hide unauthorized text.word_count
      const turn1Prompt = capturedContractMessages[0] ?? '';
      expect(turn1Prompt).toContain('[L5 WORKING_STATE]');
      expect(turn1Prompt).toContain('[AVAILABLE_MCP_TOOLS]');
      expect(turn1Prompt).toContain('text.dedupe_lines');
      expect(turn1Prompt).not.toContain('text.word_count');
      expect(turn1Prompt).not.toContain('[L8 SCRATCH]');

      // PG16 step diagnostic and step blocked_reason MUST record deterministic FORBIDDEN block
      const stepRow = (
        await pool.query<{ status: string; blocked_reason: string | null }>(
          'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).not.toBe('SUCCEEDED');
      expect(stepRow.status).not.toBe('VERIFYING');
      expect(stepRow.blocked_reason).toContain('FORBIDDEN');
      expect(stepRow.blocked_reason).toContain('text.word_count');

      const diagRow = (
        await pool.query<{ blocked_code: string | null; blocked_next_action: string | null }>(
          `SELECT blocked_code, blocked_next_action
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(diagRow.blocked_code).toBe('FORBIDDEN');
      expect(diagRow.blocked_next_action).toContain('text.word_count');
    });
  }, 60_000);

  it('Follow-up inheritedDeliverables, parent media & L5/L6 placement: DB-verifies completed parent dispatch for deliverables and materials (ignoring tampered metadata) and blocks unbound spoofed parent metadata (F-001, F-005)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `inherited-l5l6-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Inherited Context Layering Co',
        founderName: 'Founder Layer',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-inherited-l5l6:${randomUUID()}`,
      });

      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `svc-inherited-l5l6:${randomUUID()}`,
        kind: 'service',
        name: 'Governance Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
          'agent.lifecycle.manage',
        ],
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `human-inherited-l5l6:${randomUUID()}`,
        kind: 'human',
        name: 'Approver Human',
        permissions: [
          'view.query',
          'org.request.route',
          'agent.lifecycle.manage',
          'step.claim',
          'step.result.submit',
        ],
      });

      const strategyOrg = await createOrganization(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `org-inherited-l5l6:${randomUUID()}`,
        parentOrgId: co.rootOrgId,
        name: '战略复盘部',
        mandate: '承接父任务产物并产出续做分析',
      });

      const bp = await proposeBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `bp-inherited-l5l6:${randomUUID()}`,
        blueprintKey: 'followup-analyst-bp',
        homeOrgId: strategyOrg.result.id,
        roleRef: 'analyst.followup',
        missionRef: '基于父任务已验收交付物开展续做分析',
        gapRationale: '需要承接跨任务交付物上下文',
        costComparison: '避免重复调研',
        requestedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        allowedOperations: ['text.dedupe_lines'],
        touchedDomains: ['strategy'],
      });
      await reviewBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `bp-rev-inherited-l5l6:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: bp.result.stateVersion,
      });
      const manifest = await compileManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-inherited-l5l6:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        authorizedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        trialBudgetCapMicroUsd: microUsd(5_000_000n),
      });
      await evaluateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `man-eval-inherited-l5l6:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: manifest.result.stateVersion,
        rubricRef: 'eval:followup-analyst-pass',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-inherited-l5l6:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Followup Context Envelope',
        capMicroUsd: microUsd(10_000_000n),
      });
      const trial = await startManifestTrial(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-trial-inherited-l5l6:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        agentName: '续做分析师 Agent',
        parentEnvelopeId: env.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(3_000_000n),
      });
      const trialStateVersion = (
        await pool.query<{ state_version: number }>(
          'SELECT state_version FROM opc.agent_manifest_version WHERE id = $1',
          [manifest.result.manifestId],
        )
      ).rows[0]!.state_version;
      const activated = await activateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `man-act-inherited-l5l6:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        expectedStateVersion: Number(trialStateVersion),
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      const hrAgentPrincipalId =
        activated.result.activatedAgentPrincipalIds[0] ?? trial.result.agentPrincipalId;

      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'inherited-l5l6-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `inherited-l5l6-gw:${co.companyId}`],
      );

      const capturedRequests: Array<readonly { role: string; content: string }[]> = [];
      let scriptedPayloadQueue: string[] = [];
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'inherited-l5l6-gw',
          modelId: 'inherited-l5l6-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          capturedRequests.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
          const payload =
            scriptedPayloadQueue.shift() ??
            JSON.stringify({
              type: 'complete',
              summary: 'Synthesized follow-up report from inherited parent deliverable.',
              outputText:
                'Based on [来源: parent_step:parent-scan], SaaS CAC dropped 22% YoY; recommending Phase 2 expansion.',
            });
          yield { type: 'chunk', delta: payload, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: payload,
            usage: {
              inputTokens: 160,
              outputTokens: 60,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway: new ManagedMcpGateway(),
        options: { enabled: true, autoStart: false },
      });

      // 1. Complete a REAL same-company parent task with an independently verified PASS deliverable & artifact
      const parentTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `parent-task-l5l6:${randomUUID()}`,
        title: 'Phase 1 Market Scan',
        goal: 'Produce verified SaaS CAC baseline',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'parent_scan',
            title: 'Parent Market Scan',
            executionTier: 'T1',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: parentTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `parent-ready-l5l6:${randomUUID()}`,
      });
      const parentTaskId = parentTask.result.taskId;
      const parentStepId = parentTask.result.steps[0]!.stepId;
      const parentClaim = await claimStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        stepId: parentStepId,
        idempotencyKey: `parent-claim-l5l6:${randomUUID()}`,
      });
      const parentBlob = await artifactStore.writeContent({
        companyId: co.companyId,
        logicalId: 'parent-market-scan',
        bytes: Buffer.from('Verified Phase 1 report: SaaS CAC dropped 22% YoY.', 'utf8'),
      });
      const parentArtReg = await registerArtifact(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `parent-art-l5l6:${randomUUID()}`,
        taskId: parentTaskId,
        stepId: parentStepId,
        runId: parentClaim.result.runId,
        leaseId: parentClaim.result.leaseId,
        fencingEpoch: parentClaim.result.fencingEpoch,
        logicalId: 'parent-market-scan',
        contentHash: parentBlob.contentHash,
        storageRef: parentBlob.storageRef,
        byteLength: parentBlob.byteLength,
        mediaType: 'text/plain',
      });
      const parentArtifactId = parentArtReg.result.artifactId;
      const parentSubmit = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        taskId: parentTaskId,
        stepId: parentStepId,
        runId: parentClaim.result.runId,
        leaseId: parentClaim.result.leaseId,
        fencingEpoch: parentClaim.result.fencingEpoch,
        artifactId: parentArtifactId,
        idempotencyKey: `parent-submit-l5l6:${randomUUID()}`,
        output: {
          summary: 'PARENT_DELIVERABLE_SUMMARY_TOKEN_991: SaaS CAC dropped 22% YoY.',
        },
      });
      if (parentSubmit.result.kind !== 'submit_result') {
        throw new Error(`Expected submit_result, got ${parentSubmit.result.kind}`);
      }
      await verifyStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        stepId: parentStepId,
        expectedResultId: parentSubmit.result.stepResultId,
        verdict: 'PASS',
        evidenceRef: 'founder:verified-parent-scan',
        idempotencyKey: `parent-verify-l5l6:${randomUUID()}`,
      });
      const parentTaskVersion = Number(
        (
          await pool.query<{ version: string | number }>(
            'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
            [co.companyId, parentTaskId],
          )
        ).rows[0]!.version,
      );
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: parentTaskId,
        targetStatus: 'COMPLETED',
        expectedVersion: parentTaskVersion,
        idempotencyKey: `parent-complete-l5l6:${randomUUID()}`,
      });

      // Attach a real input document to the completed parent task to test bound vs. unbound parent media access (F-005)
      const parentAttachmentStored = await artifactStore.writeContent({
        companyId: co.companyId,
        logicalId: `parent-secret-brief-${randomUUID()}`,
        bytes: Buffer.from('PARENT_ATTACHMENT_CONFIDENTIAL_TOKEN_882: Q4 unit economics.', 'utf8'),
      });
      const parentAttachmentId = randomUUID();
      await pool.query(
        `INSERT INTO opc.media_attachment (
           company_id, id, uploaded_by_principal_id, task_id, direction,
           original_filename, safe_filename, media_kind, mime_type,
           byte_length, content_hash, storage_ref, meta_json
         ) VALUES (
           $1, $2, $3, $4, 'input',
           'parent-secret-brief.txt', 'parent-secret-brief.txt', 'document', 'text/plain',
           $5, $6, $7, '{}'::jsonb
         )`,
        [
          co.companyId,
          parentAttachmentId,
          co.founderPrincipalId,
          parentTaskId,
          parentAttachmentStored.byteLength,
          parentAttachmentStored.contentHash,
          parentAttachmentStored.storageRef,
        ],
      );

      // 2. Positive case: server-recorded opc.conversation_thread + opc.proposal_dispatch binding
      //    with intentionally tampered summary/stepTitle/artifactId in metadata to prove DB authority
      const parentThreadId = randomUUID();
      const proposalMsgId = randomUUID();
      const dispatchId = randomUUID();
      const tamperedArtifactId = randomUUID();

      await pool.query(
        `INSERT INTO opc.conversation_thread (
           company_id, id, created_by_principal_id, kind, task_id, title, archived
         ) VALUES ($1, $2, $3, 'task', $4, 'Phase 1 Market Scan Thread', false)`,
        [co.companyId, parentThreadId, co.founderPrincipalId, parentTaskId],
      );
      await pool.query(
        `INSERT INTO opc.conversation_message (
           company_id, id, thread_id, seq_no, role, author_principal_id, content, mode, turn_state, meta_json
         ) VALUES ($1, $2, $3, 1, 'assistant', $4, 'Follow-up proposal', 'proposal', 'COMPLETED', '{}'::jsonb)`,
        [co.companyId, proposalMsgId, parentThreadId, co.founderPrincipalId],
      );

      const followUpTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-inherited-l5l6:${randomUUID()}`,
        title: 'Phase 2 Follow-up Strategy',
        goal: 'Build Phase 2 plan incorporating verified deliverables from the completed parent task',
        envelopeId: env.result.envelopeId,
        metadata: {
          founderProposalDispatchId: dispatchId,
          sourceThreadId: parentThreadId,
          parentTaskId,
          inheritedDeliverables: [
            {
              stepId: parentStepId,
              stepTitle: 'TAMPERED_STEP_TITLE_MUST_NOT_APPEAR',
              artifactId: tamperedArtifactId,
              summary: 'TAMPERED_SUMMARY_MUST_NOT_APPEAR',
            },
          ],
        },
        steps: [
          {
            stepKey: 's1',
            title: 'Draft Phase 2 Follow-up Plan',
            executionTier: 'T2',
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await pool.query(
        `INSERT INTO opc.proposal_dispatch (
           company_id, id, thread_id, source_message_id, proposal_id, actor_principal_id,
           phase, create_idempotency_key, ready_idempotency_key, normalized_payload_json,
           public_proposal_json, frozen_attachment_ids, task_id
         ) VALUES (
           $1, $2, $3, $4, 'prop-phase2', $5,
           'DISPATCHED', $6, $7, '{}'::jsonb,
           '{}'::jsonb, '{}'::uuid[], $8
         )`,
        [
          co.companyId,
          dispatchId,
          parentThreadId,
          proposalMsgId,
          co.founderPrincipalId,
          `disp-create:${randomUUID()}`,
          `disp-ready:${randomUUID()}`,
          followUpTask.result.taskId,
        ],
      );
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: followUpTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-inherited-l5l6:${randomUUID()}`,
      });
      const stepId = followUpTask.result.steps[0]!.stepId;

      // Positive case exercises both prompt injection and reading the bound parent's attachment via materials.list_and_read
      scriptedPayloadQueue = [
        JSON.stringify({
          type: 'call_tool',
          toolName: 'materials.list_and_read',
          args: { attachmentIds: [parentAttachmentId] },
        }),
        JSON.stringify({
          type: 'complete',
          summary: 'Synthesized follow-up report from inherited parent deliverable and brief.',
          outputText:
            'Based on [来源: parent_step:parent-scan], SaaS CAC dropped 22% YoY; recommending Phase 2 expansion.',
        }),
      ];

      const tick = await rt.tick();
      expect(tick.errors).toEqual([]);
      expect(tick.executedSteps).toBe(1);

      expect(capturedRequests.length).toBe(2);
      const positiveContractMessage = capturedRequests[0]?.[1]?.content ?? '';
      const positiveTurn2History = capturedRequests[1]!
        .slice(2)
        .map((m) => m.content)
        .join('\n');

      // Must NOT place critical execution context in droppable [L8 SCRATCH]
      expect(positiveContractMessage).not.toContain('[L8 SCRATCH]');

      const l5Start = positiveContractMessage.indexOf('[L5 WORKING_STATE]');
      const l6Start = positiveContractMessage.indexOf('[L6 EVIDENCE_REFS]');
      expect(l5Start).toBeGreaterThan(-1);
      expect(l6Start).toBeGreaterThan(l5Start);

      const l5Section = positiveContractMessage.slice(l5Start, l6Start);
      const l6Section = positiveContractMessage.slice(l6Start);

      // L5 WORKING_STATE must contain executor role boundaries, authorized parent attachment inventory, and MCP tool catalog
      expect(l5Section).toContain('[EXECUTOR_ROLE_AND_BOUNDARIES]');
      expect(l5Section).toContain('analyst.followup');
      expect(l5Section).toContain('[TASK_MEDIA_ATTACHMENTS]');
      expect(l5Section).toContain('parent-secret-brief.txt');
      expect(l5Section).toContain(parentAttachmentId);
      expect(l5Section).toContain('[AVAILABLE_MCP_TOOLS]');
      expect(l5Section).toContain('text.dedupe_lines');
      expect(positiveTurn2History).toContain('PARENT_ATTACHMENT_CONFIDENTIAL_TOKEN_882');

      // L6 EVIDENCE_REFS must contain DB-verified [INHERITED_PARENT_TASK_DELIVERABLES] and NEVER tampered metadata values
      expect(l6Section).toContain('[INHERITED_PARENT_TASK_DELIVERABLES]');
      expect(l6Section).toContain(parentTaskId);
      expect(l6Section).toContain(parentStepId);
      expect(l6Section).toContain('Parent Market Scan');
      expect(l6Section).toContain(parentArtifactId);
      expect(l6Section).toContain('PARENT_DELIVERABLE_SUMMARY_TOKEN_991');
      expect(positiveContractMessage).not.toContain('TAMPERED_STEP_TITLE_MUST_NOT_APPEAR');
      expect(positiveContractMessage).not.toContain('TAMPERED_SUMMARY_MUST_NOT_APPEAR');
      expect(positiveContractMessage).not.toContain(tamperedArtifactId);

      // Provenance recorded in step_execution_diagnostic.sources_json with DB-authoritative fields
      const diagRow = (
        await pool.query<{ sources_json: unknown }>(
          `SELECT sources_json
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      const sources = Array.isArray(diagRow.sources_json)
        ? (diagRow.sources_json as Array<Record<string, unknown>>)
        : [];
      expect(sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'upstream_step',
            id: parentStepId,
            title: 'Parent Market Scan',
            sourceRef: `parent_step:${parentStepId}`,
            artifactId: parentArtifactId,
            excerptSummary: expect.stringContaining('PARENT_DELIVERABLE_SUMMARY_TOKEN_991'),
          }),
        ]),
      );

      // 3. Negative (Spoofing) case A (F-001 + F-005): direct createTask with spoofed metadata.parentTaskId
      //    and NO server-recorded completed follow-up dispatch MUST hide parent deliverables AND parent media
      //    from prompts and return zero parent files on materials.list_and_read({})!
      const spoofedTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-spoofed-inherited:${randomUUID()}`,
        title: 'Spoofed Direct Task',
        goal: 'Attempt to smuggle spoofed inheritedDeliverables and parentTaskId without server dispatch binding',
        envelopeId: env.result.envelopeId,
        metadata: {
          founderProposalDispatchId: randomUUID(),
          parentTaskId,
          inheritedDeliverables: [
            {
              stepId: parentStepId,
              stepTitle: 'SPOOFED_DIRECT_STEP_TITLE',
              artifactId: parentArtifactId,
              summary: 'SPOOFED_DIRECT_SUMMARY_TOKEN_777',
            },
          ],
        },
        steps: [
          {
            stepKey: 's1',
            title: 'Run spoofed metadata step',
            executionTier: 'T2',
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: spoofedTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-spoofed-inherited:${randomUUID()}`,
      });
      const spoofedStepId = spoofedTask.result.steps[0]!.stepId;

      const spoofStartIndex = capturedRequests.length;
      scriptedPayloadQueue = [
        JSON.stringify({
          type: 'call_tool',
          toolName: 'materials.list_and_read',
          args: {},
        }),
        JSON.stringify({
          type: 'complete',
          summary: 'Completed spoofed task after listing materials.',
          outputText: 'No parent materials or deliverables were exposed.',
        }),
      ];

      const spoofTick = await rt.tick();
      expect(spoofTick.errors).toEqual([]);
      expect(spoofTick.executedSteps).toBe(1);

      const spoofedContractMessage = capturedRequests[spoofStartIndex]?.[1]?.content ?? '';
      const spoofedAllMessages = capturedRequests
        .slice(spoofStartIndex)
        .flat()
        .map((m) => m.content)
        .join('\n');
      expect(spoofedContractMessage).not.toContain('[INHERITED_PARENT_TASK_DELIVERABLES]');
      expect(spoofedContractMessage).not.toContain('[TASK_MEDIA_ATTACHMENTS]');
      expect(spoofedContractMessage).not.toContain('SPOOFED_DIRECT_STEP_TITLE');
      expect(spoofedContractMessage).not.toContain('SPOOFED_DIRECT_SUMMARY_TOKEN_777');
      expect(spoofedContractMessage).not.toContain('PARENT_DELIVERABLE_SUMMARY_TOKEN_991');
      expect(spoofedAllMessages).not.toContain('parent-secret-brief.txt');
      expect(spoofedAllMessages).not.toContain(parentAttachmentId);
      expect(spoofedAllMessages).not.toContain('PARENT_ATTACHMENT_CONFIDENTIAL_TOKEN_882');

      const spoofDiagRow = (
        await pool.query<{ sources_json: unknown }>(
          `SELECT sources_json
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, spoofedStepId],
        )
      ).rows[0]!;
      const spoofSources = Array.isArray(spoofDiagRow.sources_json)
        ? (spoofDiagRow.sources_json as Array<Record<string, unknown>>)
        : [];
      expect(spoofSources.some((s) => s['kind'] === 'upstream_step')).toBe(false);

      // 4. Negative (Spoofing) case B (F-005): direct createTask with unbound parentTaskId explicitly requesting
      //    the parent's attachmentId via materials.list_and_read MUST fail closed with NOT_FOUND_OR_FORBIDDEN!
      const spoofedDirectReadTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-spoofed-media-read:${randomUUID()}`,
        title: 'Spoofed Direct Parent Media Read',
        goal: 'Attempt direct attachmentId read from an unbound parentTaskId',
        envelopeId: env.result.envelopeId,
        metadata: {
          parentTaskId,
        },
        steps: [
          {
            stepKey: 's1',
            title: 'Attempt unauthorized parent attachment read',
            executionTier: 'T2',
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: spoofedDirectReadTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-spoofed-media-read:${randomUUID()}`,
      });
      const spoofedDirectReadStepId = spoofedDirectReadTask.result.steps[0]!.stepId;

      const directReadStartIndex = capturedRequests.length;
      scriptedPayloadQueue = [
        JSON.stringify({
          type: 'call_tool',
          toolName: 'materials.list_and_read',
          args: { attachmentIds: [parentAttachmentId] },
        }),
      ];

      const directReadTick = await rt.tick();
      expect(directReadTick.executedSteps).toBe(0);
      expect(directReadTick.errors).toHaveLength(1);
      expect(directReadTick.errors[0]).toContain(
        'Requested material attachment not found or not authorized for this step',
      );

      const directReadAllMessages = capturedRequests
        .slice(directReadStartIndex)
        .flat()
        .map((m) => m.content)
        .join('\n');
      expect(directReadAllMessages).not.toContain('[TASK_MEDIA_ATTACHMENTS]');
      expect(directReadAllMessages).not.toContain('parent-secret-brief.txt');
      expect(directReadAllMessages).not.toContain('PARENT_ATTACHMENT_CONFIDENTIAL_TOKEN_882');

      const directReadStepRow = (
        await pool.query<{ status: string; blocked_reason: string | null }>(
          'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, spoofedDirectReadStepId],
        )
      ).rows[0]!;
      expect(directReadStepRow.status).not.toBe('SUCCEEDED');
      expect(directReadStepRow.status).not.toBe('VERIFYING');
      expect(directReadStepRow.blocked_reason).toContain('NOT_FOUND_OR_FORBIDDEN');
    });
  }, 60_000);

  it('HR manifest grant-only tool live DB re-check: blocks mid-attempt expired permission_grant with FORBIDDEN and executes zero times (F-002)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `grant-expiry-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Grant Expiry Mid-Attempt Co',
        founderName: 'Founder Revoke',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-grant-exp:${randomUUID()}`,
      });

      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `svc-grant-exp:${randomUUID()}`,
        kind: 'service',
        name: 'Governance Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
          'agent.lifecycle.manage',
        ],
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `human-grant-exp:${randomUUID()}`,
        kind: 'human',
        name: 'Approver Human',
        permissions: [
          'view.query',
          'org.request.route',
          'agent.lifecycle.manage',
          'step.claim',
          'step.result.submit',
        ],
      });

      const opsOrg = await createOrganization(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `org-grant-exp:${randomUUID()}`,
        parentOrgId: co.rootOrgId,
        name: '动态授权测试部',
        mandate: '验证运行中权限过期实时拦截',
      });

      const bp = await proposeBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `bp-grant-exp:${randomUUID()}`,
        blueprintKey: 'grant-recheck-agent-bp',
        homeOrgId: opsOrg.result.id,
        roleRef: 'ops.grant_recheck',
        missionRef: '清单仅静态允许 text.dedupe_lines',
        gapRationale: '验证临时 grant 过期即时失效',
        costComparison: '实时安全校验',
        requestedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        allowedOperations: ['text.dedupe_lines'],
        touchedDomains: ['text_ops'],
      });
      await reviewBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `bp-rev-grant-exp:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: bp.result.stateVersion,
      });
      const manifest = await compileManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-grant-exp:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        authorizedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        trialBudgetCapMicroUsd: microUsd(5_000_000n),
      });
      await evaluateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `man-eval-grant-exp:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: manifest.result.stateVersion,
        rubricRef: 'eval:grant-recheck-pass',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-grant-exp:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Grant Expiry Operating Envelope',
        capMicroUsd: microUsd(10_000_000n),
      });
      const trial = await startManifestTrial(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-trial-grant-exp:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        agentName: '临时授权测试专员 Agent',
        parentEnvelopeId: env.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(3_000_000n),
      });
      const trialStateVersion = (
        await pool.query<{ state_version: number }>(
          'SELECT state_version FROM opc.agent_manifest_version WHERE id = $1',
          [manifest.result.manifestId],
        )
      ).rows[0]!.state_version;
      const activated = await activateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `man-act-grant-exp:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        expectedStateVersion: Number(trialStateVersion),
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      const hrAgentPrincipalId =
        activated.result.activatedAgentPrincipalIds[0] ?? trial.result.agentPrincipalId;

      // Grant live permission_grant for text.word_count (NOT in manifest allowedOperations)
      await grantPermission(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        targetPrincipalId: hrAgentPrincipalId,
        permission: 'text.word_count',
        idempotencyKey: `grant-wc-live:${randomUUID()}`,
      });

      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'grant-exp-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `grant-exp-gw:${co.companyId}`],
      );

      const baseMcpGateway = new ManagedMcpGateway();
      let wordCountExecuted = 0;
      const mcpGateway: McpGatewayPort = {
        listTools: async () => [
          ...(await baseMcpGateway.listTools()),
          {
            name: 'text.word_count',
            description: 'Counts words in plain text.',
            inputSchema: {
              type: 'object',
              required: ['text'],
              properties: { text: { type: 'string' } },
              additionalProperties: false,
            },
            riskTier: 'T0',
            idempotent: true,
          },
        ],
        callTool: async (req, signal) => {
          if (req.toolName === 'text.dedupe_lines') {
            const res = await baseMcpGateway.callTool(req, signal);
            // Mid-attempt: expire the worker's grant_record for text.word_count BEFORE turn 2 runs
            await pool.query(
              `UPDATE opc.grant_record
               SET expires_at = clock_timestamp() - interval '1 second'
               WHERE company_id = $1
                 AND principal_id = $2
                 AND permission = 'text.word_count'`,
              [co.companyId, hrAgentPrincipalId],
            );
            return res;
          }
          if (req.toolName === 'text.word_count') {
            wordCountExecuted += 1;
            const raw = typeof req.arguments['text'] === 'string' ? req.arguments['text'] : '';
            return {
              callId: req.callId,
              toolName: req.toolName,
              isError: false,
              output: { words: raw.trim().length > 0 ? raw.trim().split(/\s+/).length : 0 },
              durationMs: 1,
              costMicroUsd: nonNegativeMicroUsd(0n),
            };
          }
          return await baseMcpGateway.callTool(req, signal);
        },
      };

      const capturedContractMessages: string[] = [];
      let turn = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'grant-exp-gw',
          modelId: 'grant-exp-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          turn += 1;
          capturedContractMessages.push(req.messages[1]?.content ?? '');
          const payload =
            turn === 1
              ? JSON.stringify({
                  type: 'call_tool',
                  toolName: 'text.dedupe_lines',
                  args: { text: 'a\nb\na\n' },
                })
              : JSON.stringify({
                  type: 'call_tool',
                  toolName: 'text.word_count',
                  args: { text: 'one two three' },
                });
          yield { type: 'chunk', delta: payload, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: payload,
            usage: {
              inputTokens: 120,
              outputTokens: 40,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-grant-exp:${randomUUID()}`,
        title: 'Mid-Attempt Grant Expiry Task',
        goal: 'Verify grant-only tool call is blocked with FORBIDDEN after grant expires mid-attempt',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Run dedupe then call word_count after grant expires',
            executionTier: 'T2',
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-grant-exp:${randomUUID()}`,
      });
      const stepId = task.result.steps[0]!.stepId;

      const tick = await rt.tick();

      // Turn 1 saw text.word_count in catalog while grant was live; turn 2 failed live DB check with FORBIDDEN
      expect(capturedContractMessages[0] ?? '').toContain('text.word_count');
      expect(turn).toBe(2);
      expect(wordCountExecuted).toBe(0);
      expect(tick.executedSteps).toBe(0);
      expect(tick.errors).toHaveLength(1);
      expect(tick.errors[0]).toContain(
        `Permission grant for tool "text.word_count" is expired or revoked for worker "${hrAgentPrincipalId}"`,
      );

      const stepRow = (
        await pool.query<{ status: string; blocked_reason: string | null }>(
          'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).not.toBe('SUCCEEDED');
      expect(stepRow.status).not.toBe('VERIFYING');
      expect(stepRow.blocked_reason).toContain('FORBIDDEN');
      expect(stepRow.blocked_reason).toContain('text.word_count');

      const diagRow = (
        await pool.query<{ blocked_code: string | null; blocked_next_action: string | null }>(
          `SELECT blocked_code, blocked_next_action
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(diagRow.blocked_code).toBe('FORBIDDEN');
      expect(diagRow.blocked_next_action).toContain('expired or revoked');
    });
  }, 60_000);

  it('Shared manifest predicate & filtered attachment guidance: T0 materials.list_and_read selects manifest worker without explicit allowedOperations listing (F-003) and attachment prompt omits excluded tools (F-004)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `manifest-f003-f004-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Manifest Parity & Attachment Guidance Co',
        founderName: 'Founder Parity',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-f003-f004:${randomUUID()}`,
      });

      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `svc-f003-f004:${randomUUID()}`,
        kind: 'service',
        name: 'Governance Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
          'agent.lifecycle.manage',
        ],
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `human-f003-f004:${randomUUID()}`,
        kind: 'human',
        name: 'Approver Human',
        permissions: [
          'view.query',
          'org.request.route',
          'agent.lifecycle.manage',
          'step.claim',
          'step.result.submit',
        ],
      });

      const opsOrg = await createOrganization(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `org-f003-f004:${randomUUID()}`,
        parentOrgId: co.rootOrgId,
        name: '受限文档处理部',
        mandate: '测试 T0 materials.list_and_read 选择一致性与附件工具提示过滤',
      });

      // Manifest explicitly allows ONLY text.dedupe_lines (omits materials.list_and_read, text.analyze_sources, media.process_files)
      const bp = await proposeBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `bp-f003-f004:${randomUUID()}`,
        blueprintKey: 'minimal-dedupe-manifest-bp',
        homeOrgId: opsOrg.result.id,
        roleRef: 'ops.minimal_dedupe',
        missionRef: '仅执行行去重操作的最小权限文本专员',
        gapRationale: '验证 F-003 与 F-004 行为一致性',
        costComparison: '最小权限执行体',
        requestedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        allowedOperations: ['text.dedupe_lines'],
        touchedDomains: ['docs'],
      });
      await reviewBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `bp-rev-f003-f004:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: bp.result.stateVersion,
      });
      const manifest = await compileManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-f003-f004:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        authorizedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        trialBudgetCapMicroUsd: microUsd(5_000_000n),
      });
      await evaluateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `man-eval-f003-f004:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: manifest.result.stateVersion,
        rubricRef: 'eval:minimal-dedupe-pass',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-f003-f004:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'F003/F004 Operating Envelope',
        capMicroUsd: microUsd(10_000_000n),
      });
      const trial = await startManifestTrial(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-trial-f003-f004:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        agentName: '最小权限文本专员 Agent',
        parentEnvelopeId: env.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(3_000_000n),
      });
      const trialStateVersion = (
        await pool.query<{ state_version: number }>(
          'SELECT state_version FROM opc.agent_manifest_version WHERE id = $1',
          [manifest.result.manifestId],
        )
      ).rows[0]!.state_version;
      const activated = await activateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `man-act-f003-f004:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        expectedStateVersion: Number(trialStateVersion),
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      const hrAgentPrincipalId =
        activated.result.activatedAgentPrincipalIds[0] ?? trial.result.agentPrincipalId;

      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'f003-f004-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `f003-f004-gw:${co.companyId}`],
      );

      const capturedRequests: Array<readonly { role: string; content: string }[]> = [];
      let scriptedPayloadQueue: string[] = [];
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'f003-f004-gw',
          modelId: 'f003-f004-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          capturedRequests.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
          const payload =
            scriptedPayloadQueue.shift() ??
            JSON.stringify({
              type: 'complete',
              summary: 'Processed attachment context.',
              outputText: 'Completed with authorized tools only.',
            });
          yield { type: 'chunk', delta: payload, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: payload,
            usage: {
              inputTokens: 120,
              outputTokens: 40,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const sandboxRunner: SandboxRunnerPort = {
        async run(req) {
          return {
            runId: req.runId,
            exitCode: 0,
            stdout: 'ok',
            stderr: '',
            timedOut: false,
            durationMs: 2,
            outputs: {},
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway: new ManagedMcpGateway(),
        sandboxRunner,
        options: { enabled: true, autoStart: false },
      });

      const attachDocumentFile = async (
        targetTaskId: string,
        filename: string,
        bytes: Buffer,
        mimeType = 'text/plain',
      ): Promise<string> => {
        const stored = await artifactStore.writeContent({
          companyId: co.companyId,
          logicalId: `att-${randomUUID()}`,
          bytes,
        });
        const attId = randomUUID();
        await pool.query(
          `INSERT INTO opc.media_attachment (
             company_id, id, uploaded_by_principal_id, task_id, direction,
             original_filename, safe_filename, media_kind, mime_type,
             byte_length, content_hash, storage_ref, meta_json
           ) VALUES (
             $1, $2, $3, $4, 'input',
             $5, $5, 'document', $6,
             $7, $8, $9, '{}'::jsonb
           )`,
          [
            co.companyId,
            attId,
            co.founderPrincipalId,
            targetTaskId,
            filename,
            mimeType,
            stored.byteLength,
            stored.contentHash,
            stored.storageRef,
          ],
        );
        return attId;
      };
      const attachTextFile = async (
        targetTaskId: string,
        filename: string,
        content: string,
      ): Promise<string> =>
        await attachDocumentFile(targetTaskId, filename, Buffer.from(content, 'utf8'), 'text/plain');

      // --- F-003: T0 materials.list_and_read step selects manifest worker even though allowedOperations omits materials.list_and_read ---
      const t0Task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-f003-t0:${randomUUID()}`,
        title: 'T0 Materials Read by Manifest Worker',
        goal: 'Read attached text file via built-in T0 materials.list_and_read',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'read_materials',
            title: 'Read task materials',
            executionTier: 'T0',
            capabilityRef: 'materials.list_and_read',
            input: { arguments: {} },
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await attachTextFile(t0Task.result.taskId, 'notes.txt', 'Line one\nLine two\n');
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: t0Task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-f003-t0:${randomUUID()}`,
      });
      const t0StepId = t0Task.result.steps[0]!.stepId;

      const tickT0 = await rt.tick();
      expect(tickT0.errors).toEqual([]);
      expect(tickT0.executedSteps).toBe(1);

      const t0StepRow = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, t0StepId],
        )
      ).rows[0]!;
      expect(t0StepRow.status).toBe('SUCCEEDED');

      const t0DiagRow = (
        await pool.query<{ executor_principal_id: string | null; blocked_code: string | null }>(
          `SELECT executor_principal_id, blocked_code
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, t0StepId],
        )
      ).rows[0]!;
      expect(t0DiagRow.executor_principal_id).toBe(hrAgentPrincipalId);
      expect(t0DiagRow.blocked_code).toBeNull();

      // --- F-004: Attachment prompt & binary PDF materials.list_and_read guidance omit excluded media.process_files for manifest worker ---
      const restrictedAttTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-f004-restricted:${randomUUID()}`,
        title: 'Restricted Manifest Attachment Guidance Task',
        goal: 'Ensure attachment prompt and PDF read output omit tools excluded from worker manifest',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Inspect attachment with restricted manifest worker',
            executionTier: 'T2',
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await attachTextFile(restrictedAttTask.result.taskId, 'brief.txt', 'Quarterly brief content.');
      await attachDocumentFile(
        restrictedAttTask.result.taskId,
        'quarterly-report.pdf',
        Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii'),
        'application/pdf',
      );
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: restrictedAttTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-f004-restricted:${randomUUID()}`,
      });

      const restrictedStartIdx = capturedRequests.length;
      scriptedPayloadQueue = [
        JSON.stringify({
          type: 'call_tool',
          toolName: 'materials.list_and_read',
          args: {},
        }),
        JSON.stringify({
          type: 'complete',
          summary: 'Processed attachment context.',
          outputText: 'Completed with authorized tools only.',
        }),
      ];

      const tickRestricted = await rt.tick();
      expect(tickRestricted.errors).toEqual([]);
      expect(tickRestricted.executedSteps).toBe(1);
      expect(capturedRequests.length - restrictedStartIdx).toBe(2);

      const restrictedPrompt = capturedRequests[restrictedStartIdx]?.[1]?.content ?? '';
      expect(restrictedPrompt).toContain('[TASK_MEDIA_ATTACHMENTS]');
      expect(restrictedPrompt).toContain('brief.txt');
      expect(restrictedPrompt).toContain('quarterly-report.pdf');
      expect(restrictedPrompt).toContain('materials.list_and_read');
      expect(restrictedPrompt).not.toContain('text.analyze_sources');
      expect(restrictedPrompt).not.toContain('media.process_files');
      expect(restrictedPrompt).not.toContain('ffmpeg');
      expect(restrictedPrompt).not.toContain('ffprobe');

      const restrictedTurn2History = capturedRequests[restrictedStartIdx + 1]!
        .slice(2)
        .map((m) => m.content)
        .join('\n');
      expect(restrictedTurn2History).toContain('quarterly-report.pdf');
      expect(restrictedTurn2History).toContain('upload TXT/MD/CSV/JSON plain text instead.');
      expect(restrictedTurn2History).not.toContain('media.process_files');

      // Control check: non-manifest service worker (has full toolset including sandboxRunner) DOES receive full attachment & PDF guidance
      const unrestrictedAttTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-f004-unrestricted:${randomUUID()}`,
        title: 'Unrestricted Worker Attachment Guidance Task',
        goal: 'Ensure unrestricted worker keeps full attachment and PDF tool guidance',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Inspect attachment with unrestricted service worker',
            executionTier: 'T2',
            assignedPrincipalId: workerSvc.result.principalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await attachTextFile(unrestrictedAttTask.result.taskId, 'full-brief.txt', 'Full brief content.');
      await attachDocumentFile(
        unrestrictedAttTask.result.taskId,
        'full-report.pdf',
        Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii'),
        'application/pdf',
      );
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: unrestrictedAttTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-f004-unrestricted:${randomUUID()}`,
      });

      const unrestrictedStartIdx = capturedRequests.length;
      scriptedPayloadQueue = [
        JSON.stringify({
          type: 'call_tool',
          toolName: 'materials.list_and_read',
          args: {},
        }),
        JSON.stringify({
          type: 'complete',
          summary: 'Processed unrestricted attachment context.',
          outputText: 'Completed with full toolset.',
        }),
      ];

      const tickUnrestricted = await rt.tick();
      expect(tickUnrestricted.errors).toEqual([]);
      expect(tickUnrestricted.executedSteps).toBe(1);
      expect(capturedRequests.length - unrestrictedStartIdx).toBe(2);

      const unrestrictedPrompt = capturedRequests[unrestrictedStartIdx]?.[1]?.content ?? '';
      expect(unrestrictedPrompt).toContain('[TASK_MEDIA_ATTACHMENTS]');
      expect(unrestrictedPrompt).toContain('full-brief.txt');
      expect(unrestrictedPrompt).toContain('full-report.pdf');
      expect(unrestrictedPrompt).toContain('materials.list_and_read');
      expect(unrestrictedPrompt).toContain('text.analyze_sources');
      expect(unrestrictedPrompt).toContain('media.process_files');

      const unrestrictedTurn2History = capturedRequests[unrestrictedStartIdx + 1]!
        .slice(2)
        .map((m) => m.content)
        .join('\n');
      expect(unrestrictedTurn2History).toContain('full-report.pdf');
      expect(unrestrictedTurn2History).toContain('extract text via media.process_files');

      // --- F-002 (descriptor-only gateway): allowed T0 tool succeeds on manifest worker BOTH with and without opc.media_attachment ---
      const baseManagedGateway = new ManagedMcpGateway();
      const descriptorOnlyMcpGateway: McpGatewayPort = {
        listTools: async () => await baseManagedGateway.listTools(),
        callTool: async (req, signal) => await baseManagedGateway.callTool(req, signal),
      };

      const rtDescriptorWithMedia = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway: descriptorOnlyMcpGateway,
        options: { enabled: true, autoStart: false },
      });
      const t0DescriptorTask1 = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-f002-desc-media:${randomUUID()}`,
        title: 'Descriptor-Only Gateway T0 With Media Table',
        goal: 'Execute allowed T0 text.dedupe_lines through descriptor-only MCP gateway',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'dedupe_with_media',
            title: 'Dedupe lines via descriptor-only gateway',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { arguments: { text: 'x\ny\nx\n' } },
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: t0DescriptorTask1.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-f002-desc-media:${randomUUID()}`,
      });
      const tickDescMedia = await rtDescriptorWithMedia.tick();
      expect(tickDescMedia.errors).toEqual([]);
      expect(tickDescMedia.executedSteps).toBe(1);
      const descMediaStepStatus = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, t0DescriptorTask1.result.steps[0]!.stepId],
        )
      ).rows[0]!.status;
      expect(descMediaStepStatus).toBe('SUCCEEDED');

      // Legacy schema path (no opc.media_attachment table): non-media-table manifest wrapper must still allow T0 descriptor-only tools
      await pool.query('DROP TABLE opc.media_attachment');
      const rtDescriptorLegacy = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway: descriptorOnlyMcpGateway,
        options: { enabled: true, autoStart: false },
      });
      const t0DescriptorTask2 = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-f002-desc-legacy:${randomUUID()}`,
        title: 'Descriptor-Only Gateway T0 Legacy Schema',
        goal: 'Execute allowed T0 text.dedupe_lines through non-media-table manifest wrapper',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'dedupe_legacy',
            title: 'Dedupe lines on legacy schema',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { arguments: { text: 'a\nb\na\n' } },
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: t0DescriptorTask2.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-f002-desc-legacy:${randomUUID()}`,
      });
      const tickDescLegacy = await rtDescriptorLegacy.tick();
      expect(tickDescLegacy.errors).toEqual([]);
      expect(tickDescLegacy.executedSteps).toBe(1);
      const descLegacyStepStatus = (
        await pool.query<{ status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, t0DescriptorTask2.result.steps[0]!.stepId],
        )
      ).rows[0]!.status;
      expect(descLegacyStepStatus).toBe('SUCCEEDED');
    });
  }, 60_000);

  it('HR manifest live DB re-check on static tools: emergency revokeManifest mid-attempt blocks statically allowed text.dedupe_lines with FORBIDDEN and executes zero times (F-001)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `manifest-revoke-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Manifest Revocation Mid-Attempt Co',
        founderName: 'Founder Emergency',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-man-rev:${randomUUID()}`,
      });

      const workerSvc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `svc-man-rev:${randomUUID()}`,
        kind: 'service',
        name: 'Governance Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.claim',
          'step.result.submit',
          'step.verify',
          'view.query',
          'agent.lifecycle.manage',
        ],
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `human-man-rev:${randomUUID()}`,
        kind: 'human',
        name: 'Approver Human',
        permissions: [
          'view.query',
          'org.request.route',
          'agent.lifecycle.manage',
          'step.claim',
          'step.result.submit',
        ],
      });

      const opsOrg = await createOrganization(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `org-man-rev:${randomUUID()}`,
        parentOrgId: co.rootOrgId,
        name: '紧急吊销测试部',
        mandate: '验证清单运行中紧急吊销实时阻断静态允许工具',
      });

      const bp = await proposeBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `bp-man-rev:${randomUUID()}`,
        blueprintKey: 'static-tool-revoke-bp',
        homeOrgId: opsOrg.result.id,
        roleRef: 'ops.static_revoke',
        missionRef: '静态允许 text.dedupe_lines 的测试专员',
        gapRationale: '验证清单吊销后静态工具被实时拦截',
        costComparison: '紧急吊销零漏放',
        requestedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        allowedOperations: ['text.dedupe_lines'],
        touchedDomains: ['text_ops'],
      });
      await reviewBlueprint(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `bp-rev-man-rev:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: bp.result.stateVersion,
      });
      const manifest = await compileManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-man-rev:${randomUUID()}`,
        blueprintId: bp.result.blueprintId,
        authorizedGrants: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
        trialBudgetCapMicroUsd: microUsd(5_000_000n),
      });
      await evaluateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: workerSvc.result.principalId,
        idempotencyKey: `man-eval-man-rev:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: manifest.result.stateVersion,
        rubricRef: 'eval:static-revoke-pass',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-man-rev:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Manifest Revoke Operating Envelope',
        capMicroUsd: microUsd(10_000_000n),
      });
      const trial = await startManifestTrial(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `man-trial-man-rev:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        agentName: '紧急吊销测试专员 Agent',
        parentEnvelopeId: env.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(3_000_000n),
      });
      const trialStateVersion = (
        await pool.query<{ state_version: number }>(
          'SELECT state_version FROM opc.agent_manifest_version WHERE id = $1',
          [manifest.result.manifestId],
        )
      ).rows[0]!.state_version;
      const activated = await activateManifest(bus, {
        companyId: co.companyId,
        actorPrincipalId: secondHuman.result.principalId,
        idempotencyKey: `man-act-man-rev:${randomUUID()}`,
        manifestId: manifest.result.manifestId,
        expectedStateVersion: Number(trialStateVersion),
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      const hrAgentPrincipalId =
        activated.result.activatedAgentPrincipalIds[0] ?? trial.result.agentPrincipalId;

      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'man-rev-gw', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `man-rev-gw:${co.companyId}`],
      );

      const baseMcpGateway = new ManagedMcpGateway();
      let dedupeExecuted = 0;
      const mcpGateway: McpGatewayPort = {
        listTools: async () => await baseMcpGateway.listTools(),
        callTool: async (req, signal) => {
          if (req.toolName === 'text.dedupe_lines') {
            dedupeExecuted += 1;
          }
          return await baseMcpGateway.callTool(req, signal);
        },
      };

      let turn = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'man-rev-gw',
          modelId: 'man-rev-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 32_000,
          maxOutputTokens: 2_048,
        }),
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          turn += 1;
          let payload: string;
          if (turn === 1) {
            // Turn 1 invokes statically allowed materials.list_and_read while manifest & lease are live
            payload = JSON.stringify({
              type: 'call_tool',
              toolName: 'materials.list_and_read',
              args: {},
            });
          } else {
            // Mid-attempt during Turn 2 streaming (after gateway slot handoff, before callTool begins):
            // emergency revokeManifest quarantines worker, revokes binding/manifest, and fences lease/run
            const activeManifestVersion = (
              await pool.query<{ state_version: number }>(
                'SELECT state_version FROM opc.agent_manifest_version WHERE company_id = $1 AND id = $2',
                [co.companyId, manifest.result.manifestId],
              )
            ).rows[0]!.state_version;
            const revoked = await revokeManifest(bus, {
              companyId: co.companyId,
              actorPrincipalId: co.founderPrincipalId,
              idempotencyKey: `man-revoke-mid:${randomUUID()}`,
              manifestId: manifest.result.manifestId,
              expectedStateVersion: Number(activeManifestVersion),
              reason: 'Emergency revocation mid-attempt (F-001)',
            });
            expect(revoked.result.manifest.state).toBe('REVOKED');
            expect(revoked.result.revokedLeaseIds.length).toBeGreaterThanOrEqual(1);

            // Turn 2 now attempts to invoke statically permitted text.dedupe_lines
            payload = JSON.stringify({
              type: 'call_tool',
              toolName: 'text.dedupe_lines',
              args: { text: 'alpha\nbeta\nalpha\n' },
            });
          }
          yield { type: 'chunk', delta: payload, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: payload,
            usage: {
              inputTokens: 120,
              outputTokens: 40,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const rt = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-man-rev:${randomUUID()}`,
        title: 'Mid-Attempt Manifest Revocation Task',
        goal: 'Verify statically allowed text.dedupe_lines is blocked with FORBIDDEN after emergency revokeManifest mid-attempt',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Read materials then invoke statically allowed dedupe after manifest revocation',
            executionTier: 'T2',
            assignedPrincipalId: hrAgentPrincipalId,
            fallbackPolicy: 'BLOCK',
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `ready-man-rev:${randomUUID()}`,
      });
      const stepId = task.result.steps[0]!.stepId;

      const tick = await rt.tick();

      // Turn 1 materials.list_and_read succeeded; Turn 2 statically allowed text.dedupe_lines was blocked BEFORE execution
      expect(turn).toBe(2);
      expect(dedupeExecuted).toBe(0);
      expect(tick.executedSteps).toBe(0);
      expect(tick.errors).toHaveLength(1);
      expect(tick.errors[0]).toContain(
        `Assigned agent manifest "${manifest.result.manifestKey}" or active execution lease is no longer valid for worker "${hrAgentPrincipalId}"`,
      );

      const stepRow = (
        await pool.query<{ status: string; blocked_reason: string | null }>(
          'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).not.toBe('SUCCEEDED');
      expect(stepRow.status).not.toBe('VERIFYING');
      expect(stepRow.blocked_reason).toContain('FORBIDDEN');

      const diagRow = (
        await pool.query<{ blocked_code: string | null; blocked_next_action: string | null }>(
          `SELECT blocked_code, blocked_next_action
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepId],
        )
      ).rows[0]!;
      expect(diagRow.blocked_code).toBe('FORBIDDEN');
      expect(diagRow.blocked_next_action).toContain('no longer valid');
    });
  }, 60_000);

  it('A1:F-003: cross-tenant and missing clarification access via HTTP and direct Kernel writes strictly +1 caller-tenant DENY audit targeting clarification_request', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(
        join(tempRoot, `clar-tenant-deny-${randomUUID()}`),
      );

      const victimCo = await bootstrapCompany(pool, {
        companyName: 'Clarification Victim Alpha',
        founderName: 'Victim Founder',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `clar-victim-boot:${randomUUID()}`,
      });
      const callerCo = await bootstrapCompany(pool, {
        companyName: 'Clarification Caller Beta',
        founderName: 'Caller Founder',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 8, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `clar-caller-boot:${randomUUID()}`,
      });

      const victimWorker = await createPrincipal(bus, {
        companyId: victimCo.companyId,
        actorPrincipalId: victimCo.founderPrincipalId,
        idempotencyKey: `clar-victim-worker:${randomUUID()}`,
        kind: 'service',
        name: 'Victim Worker',
        permissions: ['step.claim', 'step.result.submit'],
      });
      const callerHuman = await createPrincipal(bus, {
        companyId: callerCo.companyId,
        actorPrincipalId: callerCo.founderPrincipalId,
        idempotencyKey: `clar-caller-human:${randomUUID()}`,
        kind: 'human',
        name: 'Foreign Active Human',
        permissions: ['view.query', 'task.create', 'task.transition'],
        issueApiToken: true,
      });

      const victimTask = await createTask(bus, {
        companyId: victimCo.companyId,
        actorPrincipalId: victimCo.founderPrincipalId,
        idempotencyKey: `clar-victim-task:${randomUUID()}`,
        title: 'Victim Clarification Task',
        steps: [{ stepKey: 's1', title: 'Ask victim clarification', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: victimCo.companyId,
        actorPrincipalId: victimCo.founderPrincipalId,
        taskId: victimTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: `clar-victim-ready:${randomUUID()}`,
      });
      const victimClaim = await claimStep(bus, {
        companyId: victimCo.companyId,
        actorPrincipalId: victimWorker.result.principalId,
        stepId: victimTask.result.steps[0]!.stepId,
        idempotencyKey: `clar-victim-claim:${randomUUID()}`,
      });
      const clarSubmit = await submitStepOutcome(bus, {
        kind: 'request_clarification',
        companyId: victimCo.companyId,
        actorPrincipalId: victimWorker.result.principalId,
        taskId: victimTask.result.taskId,
        stepId: victimTask.result.steps[0]!.stepId,
        runId: victimClaim.result.runId,
        leaseId: victimClaim.result.leaseId,
        fencingEpoch: victimClaim.result.fencingEpoch,
        anchorId: victimClaim.result.anchorId,
        anchorSequence: victimClaim.result.anchorSequence,
        question: 'Victim confidential clarification question?',
        rationale: 'Verify cross-tenant DENY audit coverage',
        options: ['A', 'B'],
        resumeHint: 'Resume after answer',
        idempotencyKey: `clar-victim-submit:${randomUUID()}`,
      });
      if (clarSubmit.result.kind !== 'request_clarification') {
        throw new Error(`Expected request_clarification, got ${clarSubmit.result.kind}`);
      }
      const victimClarId = clarSubmit.result.clarificationId;
      const missingClarId = randomUUID();

      const app = createOpcServer({
        pool,
        bus,
        artifactStore,
        mcpGateway: new ManagedMcpGateway(),
        modelGateway: {
          describe: () => ({
            providerId: 'mock-clar-deny',
            modelId: 'codex/gpt-6-luna',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: true,
            maxContextTokens: 128_000,
            maxOutputTokens: 4_096,
          }),
          async *invokeStream(): AsyncIterable<ModelStreamEvent> {
            throw new Error('Model gateway must never run on rejected clarification chat');
          },
        },
      });
      await app.ready();

      try {
        const callerThreadRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${callerHuman.result.apiToken!}` },
          payload: { kind: 'inbox', title: 'Caller Foreign Inbox Thread' },
        });
        expect(callerThreadRes.statusCode).toBe(201);
        const callerThreadId = (callerThreadRes.json() as { thread: { threadId: string } }).thread
          .threadId;

        const countClarDenies = async (cid: string, targetId: string): Promise<number> => {
          const res = await pool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.audit_log
             WHERE company_id = $1
               AND principal_id = $2
               AND decision = 'DENY'
               AND target_type = 'clarification_request'
               AND target_id = $3`,
            [cid, callerHuman.result.principalId, targetId],
          );
          return Number(res.rows[0]!.cnt);
        };
        const countVictimDenies = async (targetId: string): Promise<number> => {
          const res = await pool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.audit_log
             WHERE company_id = $1
               AND decision = 'DENY'
               AND target_id = $2`,
            [victimCo.companyId, targetId],
          );
          return Number(res.rows[0]!.cnt);
        };

        let expectedCallerVictimDenies = await countClarDenies(callerCo.companyId, victimClarId);
        let expectedCallerMissingDenies = await countClarDenies(callerCo.companyId, missingClarId);
        expect(await countVictimDenies(victimClarId)).toBe(0);

        // 1. HTTP POST /api/founder-desk/clarifications/:id/answer (cross-tenant -> 404, strictly +1 DENY)
        const httpDirectRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/clarifications/${victimClarId}/answer`,
          headers: { authorization: `Bearer ${callerHuman.result.apiToken!}` },
          payload: {
            answerText: 'Foreign tenant hijack attempt via direct endpoint',
            idempotencyKey: `clar-http-direct:${randomUUID()}`,
          },
        });
        expect(httpDirectRes.statusCode).toBe(404);
        expect((httpDirectRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expectedCallerVictimDenies += 1;
        expect(await countClarDenies(callerCo.companyId, victimClarId)).toBe(
          expectedCallerVictimDenies,
        );

        // 2. HTTP POST /api/founder-desk/chat without threadId + answerClarificationId (cross-tenant -> 404, strictly +1 DENY)
        const httpChatDirectRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${callerHuman.result.apiToken!}` },
          payload: {
            requestId: randomUUID(),
            answerClarificationId: victimClarId,
            messages: [{ role: 'user', content: 'Foreign tenant hijack via chat' }],
          },
        });
        expect(httpChatDirectRes.statusCode).toBe(404);
        expect((httpChatDirectRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expectedCallerVictimDenies += 1;
        expect(await countClarDenies(callerCo.companyId, victimClarId)).toBe(
          expectedCallerVictimDenies,
        );

        // 3. HTTP POST /api/founder-desk/chat with caller's threadId + answerClarificationId (cross-tenant -> 404, strictly +1 DENY)
        const httpChatThreadedRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${callerHuman.result.apiToken!}` },
          payload: {
            requestId: randomUUID(),
            threadId: callerThreadId,
            answerClarificationId: victimClarId,
            messages: [{ role: 'user', content: 'Foreign tenant hijack via threaded chat' }],
          },
        });
        expect(httpChatThreadedRes.statusCode).toBe(404);
        expect((httpChatThreadedRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expectedCallerVictimDenies += 1;
        expect(await countClarDenies(callerCo.companyId, victimClarId)).toBe(
          expectedCallerVictimDenies,
        );

        // 4. Direct Kernel answerClarificationRequest from foreign active human -> NOT_FOUND_OR_FORBIDDEN + strictly +1 DENY
        await expect(
          answerClarificationRequest(bus, {
            companyId: callerCo.companyId,
            actorPrincipalId: callerHuman.result.principalId,
            idempotencyKey: `clar-kernel-direct:${randomUUID()}`,
            clarificationId: victimClarId,
            answerText: 'Foreign tenant hijack via direct Kernel call',
          }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND_OR_FORBIDDEN' });
        expectedCallerVictimDenies += 1;
        expect(await countClarDenies(callerCo.companyId, victimClarId)).toBe(
          expectedCallerVictimDenies,
        );

        // 5. Missing clarification UUID via HTTP and direct Kernel also writes strictly +1 caller-tenant DENY each
        const httpMissingRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${callerHuman.result.apiToken!}` },
          payload: {
            requestId: randomUUID(),
            threadId: callerThreadId,
            answerClarificationId: missingClarId,
            messages: [{ role: 'user', content: 'Probe nonexistent clarification' }],
          },
        });
        expect(httpMissingRes.statusCode).toBe(404);
        expect((httpMissingRes.json() as { error?: { code?: string } }).error?.code).toBe(
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expectedCallerMissingDenies += 1;
        expect(await countClarDenies(callerCo.companyId, missingClarId)).toBe(
          expectedCallerMissingDenies,
        );

        await expect(
          answerClarificationRequest(bus, {
            companyId: callerCo.companyId,
            actorPrincipalId: callerHuman.result.principalId,
            idempotencyKey: `clar-kernel-missing:${randomUUID()}`,
            clarificationId: missingClarId,
            answerText: 'Probe nonexistent clarification via Kernel',
          }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND_OR_FORBIDDEN' });
        expectedCallerMissingDenies += 1;
        expect(await countClarDenies(callerCo.companyId, missingClarId)).toBe(
          expectedCallerMissingDenies,
        );

        // Victim company receives zero audit entries and clarification remains OPEN
        expect(await countVictimDenies(victimClarId)).toBe(0);
        const clarStatusRow = (
          await pool.query<{ readonly status: string }>(
            'SELECT status FROM opc.clarification_request WHERE company_id = $1 AND id = $2',
            [victimCo.companyId, victimClarId],
          )
        ).rows[0]!;
        expect(clarStatusRow.status).toBe('OPEN');
      } finally {
        await app.close();
      }
    });
  }, 60_000);
});
