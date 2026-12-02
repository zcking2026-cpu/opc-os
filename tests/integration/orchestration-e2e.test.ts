import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import { OpcServerBackgroundRuntime } from '../../apps/server/src/background-runtime.js';
import {
  DeterministicEmbeddingProvider,
  HttpModelGateway,
  LocalArtifactStore,
  MAGPIE_CODEX_MODELS,
  ManagedMcpGateway,
  buildPricingMapFromCatalog,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import {
  promoteMemory,
  proposeMemory,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  createTask,
  openEnvelope,
  prepareAction,
  runMigrations,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  activateManifest,
  compileManifest,
  createOrganization,
  evaluateManifest,
  proposeBlueprint,
  reviewBlueprint,
  startManifestTrial,
} from '../../packages/org/src/index.js';
import { microUsd, nonNegativeMicroUsd } from '../../packages/shared/src/index.js';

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
        const revJson = revChat.json() as { mode: string; planRevision: Record<string, unknown> };
        expect(revJson.mode).toBe('plan_revision');

        // Apply plan revision -> plan_version=2, reuses step_1, cancels step_2, adds step_3!
        const replanRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${disp.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: d1.version,
            expectedPlanVersion: d1.planVersion,
            changeSummary: String(revJson.planRevision['summary']),
            newGoal: String(revJson.planRevision['newGoal']),
            newAcceptanceCriteria: revJson.planRevision['newAcceptanceCriteria'],
            reuseStepKeys: [step1Key],
            cancelStepKeys: [step2Key],
            addSteps: revJson.planRevision['addSteps'],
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
          if (allText.includes('授权公司业务快照')) {
            const deskJson = JSON.stringify({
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
        const replanAppr = await app2.inject({
          method: 'POST',
          url: `/api/founder-desk/tasks/${tAppr.result.taskId}/replan`,
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: {
            expectedVersion: 2,
            expectedPlanVersion: 1,
            changeSummary: '修改邮件收件人与内容，作废旧审批',
            cancelStepKeys: ['send_mail'],
            addSteps: [{ title: '发送修订版方案邮件', intensity: 'light' }],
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
});
