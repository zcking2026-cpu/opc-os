import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createOpcServer,
  OpcServerBackgroundRuntime,
  type QaMcpIsolationPolicy,
} from '../../../apps/server/src/app.js';
import {
  assignExperimentSamples,
  completeExperiment,
  createExperiment,
  executeExperimentAssignment,
  promoteMemory,
  proposeChange,
  proposeMemory,
  publishCapability,
  recordCapabilityEvaluation,
  recordExperimentOutcome,
  registerCapabilityVersion,
  registerExperimentVariant,
  registerWeightPolicy,
  runSandboxedRdTask,
  verifyChangeCandidate,
  verifyMemory,
} from '../../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  ExternalMcpManager,
  HOLDOUT_NEWS_BATCH_V1,
  HttpModelGateway,
  LocalArtifactStore,
  MAGPIE_CODEX_MODELS,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
  buildPricingMapFromCatalog,
  type ExternalMcpImageCapture,
  type ModelGatewayPort,
  type SandboxRunRequest,
  type SandboxRunnerPort,
} from '../../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  generateApiToken,
  hashApiToken,
  openEnvelope,
  prepareAction,
  registerArtifact,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../../packages/kernel/src/index.js';
import { createOrganization, proposeBlueprint } from '../../../packages/org/src/index.js';
import {
  canonicalizeJson,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  type CompanyId,
  type EnvelopeId,
  type PrincipalId,
  type StepId,
  type TaskId,
} from '../../../packages/shared/src/index.js';
import {
  startLoopbackAllowlistProxy,
  type LoopbackAllowlistProxyHandle,
} from './loopback-proxy.js';

export type IsolatedPgPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];
export type OpcFastifyInstance = ReturnType<typeof createOpcServer>;

export const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
export const DEFAULT_CONSOLE_DIST_DIR = resolve(process.cwd(), 'apps/console/dist');

function buildSseStreamResponse(
  text: string,
  usage: { readonly prompt_tokens: number; readonly completion_tokens: number },
): Response {
  const encoder = new TextEncoder();
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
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

/**
 * Deterministic mock ModelGateway backed by real `HttpModelGateway` SSE parsing.
 * Responds authentically to both Founder Desk chat turns (structured task proposals / status replies)
 * and `AgentHarness` worker step executions (`ModelDecision` JSON).
 */
export function createDeterministicQaModelGateway(): HttpModelGateway {
  return new HttpModelGateway({
    baseUrl: 'http://127.0.0.1:0/v1',
    apiKey: 'qa-deterministic-key',
    providerId: 'magpie',
    defaultModel: 'codex/gpt-6.2-sol',
    pricingByModel: buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS),
    models: MAGPIE_CODEX_MODELS,
    fetchFn: async (_input, init) => {
      const bodyStr = String(init?.body ?? '{}');
      const parsed = JSON.parse(bodyStr) as {
        readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
      };
      const messages = parsed.messages ?? [];
      const combinedText = messages
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
        .join('\n');
      const lastUser = [...messages]
        .reverse()
        .find((m) => m.role === 'user');
      const lastUserText =
        typeof lastUser?.content === 'string'
          ? lastUser.content
          : JSON.stringify(lastUser?.content ?? '');

      // Founder Desk chat schema detection
      if (
        combinedText.includes('taskProposal') ||
        combinedText.includes('Founder Desk') ||
        combinedText.includes('status_answer')
      ) {
        const hasInFlightTaskContext =
          combinedText.includes('[IN_FLIGHT_TASK_REPLAN_AND_CONTROL_CONTEXT]') ||
          combinedText.includes('[FOCUSED_TASK_CONTEXT]');
        const asksPlanRevision =
          hasInFlightTaskContext &&
          /(?:修改.*(?:任务|要求|方案|计划)|调整.*(?:方案|计划|要求|步骤)|新增步骤|增加.*步骤|补充要求.*步骤|变更.*(?:方案|计划|要求)|覆盖.*华东|华东区|升级方案|重规划)/i.test(
            lastUserText,
          );
        if (asksPlanRevision) {
          const addStepTitle = lastUserText.includes('华东')
            ? '华东区渠道复盘'
            : '新增需求专项复盘';
          const revisedGoal = lastUserText.includes('华东')
            ? '在原季度渠道复盘基础上补充华东区渠道复盘与区域增长策略建议'
            : `按最新修改要求升级原任务目标：${lastUserText.slice(0, 120)}`;
          const revisionJson = JSON.stringify({
            mode: 'plan_revision',
            reply: `已为您整理任务方案更新建议：保留既有基础步骤并新增「${addStepTitle}」，点击确认后将直接在原任务上升级计划并继续执行。`,
            planRevision: {
              summary: `新增「${addStepTitle}」并升级当前任务目标`,
              impactSummary: `保留已有前置阶段成果，并在原任务上追加「${addStepTitle}」步骤（不新建重复任务）。`,
              newGoal: revisedGoal,
              newAcceptanceCriteria: [
                '保留原有核心区域渠道基线复盘',
                `输出「${addStepTitle}」专项洞察与可执行行动项`,
              ],
              reuseStepKeys: ['step-1'],
              addSteps: [
                {
                  title: addStepTitle,
                  intensity: 'light',
                },
              ],
              addedDimensions: [addStepTitle],
            },
            followUpQuestions: ['确认更新计划后是否需要重点对比华东核心渠道转化率？'],
          });
          return buildSseStreamResponse(revisionJson, { prompt_tokens: 460, completion_tokens: 180 });
        }

        const asksResearchOrTask =
          /调研|研究|竞品|方案|任务|分析|报告|research|competitor/i.test(lastUserText);
        if (asksResearchOrTask) {
          const responseJson = JSON.stringify({
            mode: 'proposal',
            reply: '已为您整理好 AI 竞品深度调研方案，确认后即可启动团队执行并生成结构化报告。',
            taskProposal: {
              title: 'AI 竞品深度调研',
              goal: '对比 3 家主流 AI 协作平台的核心能力与定价，并输出产品建议',
              acceptanceCriteria: ['覆盖 3 家代表性竞品对比', '给出可落地的产品与定价建议'],
              intensity: 'light',
              steps: [{ title: '整理竞品分析报告' }],
            },
            followUpQuestions: ['是否需要重点关注企业审批能力？'],
          });
          return buildSseStreamResponse(responseJson, { prompt_tokens: 420, completion_tokens: 140 });
        }

        const replyJson = JSON.stringify({
          mode: 'status_answer',
          reply: `已记录您的补充要求：「${lastUserText.slice(0, 80)}」。我会按更新后的方向继续推进。`,
          followUpQuestions: ['是否需要调整交付优先级？'],
        });
        return buildSseStreamResponse(replyJson, { prompt_tokens: 300, completion_tokens: 75 });
      }

      // AgentHarness T1-T5 ModelDecision JSON response
      const workerDecisionJson = JSON.stringify({
        type: 'complete',
        summary: '已完成 3 家 AI 协作平台的竞品深度调研与对比建议。',
        outputText: [
          '# AI 竞品深度调研报告',
          '',
          '## 1. 竞品核心对比',
          '- **竞品 A（对话助手型）**：上手快，但缺少长任务状态机与人工审批控制。',
          '- **竞品 B（多智能体编排型）**：支持多 Agent 协作，但权限隔离与成本治理薄弱。',
          '- **竞品 C（企业工作流型）**：治理完善，但普通业务负责人配置成本高。',
          '',
          '## 2. 落地建议',
          '1. 坚持「自然语言交办 -> 可视化进展 -> 受控审批 -> 成果验收」四步闭环。',
          '2. 保持工作台与运维空间一致的中文信息架构与清晰下一步引导。',
        ].join('\n'),
      });
      return buildSseStreamResponse(workerDecisionJson, { prompt_tokens: 510, completion_tokens: 210 });
    },
  });
}

export interface SeededVerifyingTask {
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly stepResultId: string;
  readonly artifactId: string;
  readonly title: string;
}

export interface SeededMultiVerifyingStepsTask {
  readonly taskId: TaskId;
  readonly title: string;
  readonly steps: readonly {
    readonly stepId: StepId;
    readonly stepResultId: string;
    readonly artifactId: string;
    readonly title: string;
  }[];
}

export interface SeededClarificationTask {
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly clarificationId: string;
  readonly title: string;
}

export interface SeededPendingApproval {
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly actionIntentId: string;
  readonly approvalId: string;
  readonly title: string;
}

export interface SeededFailedTask {
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly title: string;
}

export interface SeededModifiableTask {
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly threadId: string;
  readonly title: string;
  readonly goal: string;
  readonly planVersion: number;
}

export interface SeededHrLifecycleGoalFixture {
  readonly departmentOrgId: string;
  readonly departmentName: string;
  readonly seededBlueprintId: string;
  readonly seededBlueprintKey: string;
  readonly targetAgentPrincipalId: PrincipalId;
  readonly targetAgentName: string;
}

export interface SeededModelsMemoryGoalFixture {
  readonly policyId: string;
  readonly policyScope: string;
  readonly conflictId: string;
  readonly memoryIdA: string;
  readonly memoryIdB: string;
  readonly memoryATitle: string;
  readonly memoryBTitle: string;
  readonly scopeRef: string;
  readonly factKey: string;
  readonly searchQuery: string;
}

export interface SeededEvolutionBudgetGoalFixture {
  readonly evaluatorPrincipalId: PrincipalId;
  readonly capabilityId: string;
  readonly targetCapabilitySlug: string;
  readonly baselineVersionId: string;
  readonly candidateVersionId: string;
  readonly evaluationId: string;
  readonly proposalId: string;
  readonly proposalTitle: string;
  readonly baselineHash: string;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly baselineArmCode: string;
  readonly variantArmCode: string;
  readonly budgetEnvelopeId: EnvelopeId;
  readonly budgetEnvelopeLabel: string;
}

export interface IsolatedOpcBrowserApp {
  readonly pool: IsolatedPgPool;
  readonly bus: CommandBus;
  readonly app: OpcFastifyInstance;
  readonly backgroundRuntime: OpcServerBackgroundRuntime;
  readonly artifactStore: LocalArtifactStore;
  readonly mcpGateway: ManagedMcpGateway;
  readonly externalMcpManager: ExternalMcpManager;
  readonly modelGateway: ModelGatewayPort;
  readonly proxy: LoopbackAllowlistProxyHandle;
  readonly origin: string;
  readonly port: number;
  readonly tempDir: string;
  readonly companyId: CompanyId;
  readonly companyName: string;
  readonly rootOrgId: string;
  readonly budgetAccountId: string;
  readonly operatingEnvelopeId: EnvelopeId;
  readonly providerAccountId: string;
  readonly founderPrincipalId: PrincipalId;
  readonly founderToken: string;
  readonly approverPrincipalId: PrincipalId;
  readonly approverToken: string;
  readonly workerPrincipalId: PrincipalId;
  readonly workerToken: string;
  readonly reconcilerPrincipalId: PrincipalId;
  readonly coordinatorPrincipalId: PrincipalId;
  tickWorkersOnce(): Promise<void>;
  seedVerifyingTask(input?: {
    readonly title?: string;
    readonly goal?: string;
    readonly stepTitle?: string;
    readonly deliverableMarkdown?: string;
    readonly maxAttempts?: number;
  }): Promise<SeededVerifyingTask>;
  seedMultiVerifyingStepsTask(input?: {
    readonly title?: string;
    readonly goal?: string;
    readonly stepTitles?: readonly [string, string, ...string[]];
    readonly maxAttempts?: number;
  }): Promise<SeededMultiVerifyingStepsTask>;
  seedWaitingUserClarificationTask(input?: {
    readonly title?: string;
    readonly goal?: string;
    readonly stepTitle?: string;
    readonly question?: string;
    readonly rationale?: string;
    readonly options?: readonly string[];
  }): Promise<SeededClarificationTask>;
  seedPendingApprovalAction(input?: {
    readonly taskTitle?: string;
    readonly recipient?: string;
    readonly subject?: string;
    readonly body?: string;
  }): Promise<SeededPendingApproval>;
  seedFailedTask(input?: {
    readonly title?: string;
    readonly stepTitle?: string;
    readonly failureReason?: string;
  }): Promise<SeededFailedTask>;
  seedLongRunningTaskForModification(input?: {
    readonly title?: string;
    readonly goal?: string;
    readonly stepTitle?: string;
    readonly initialStatus?: 'READY' | 'VERIFYING';
  }): Promise<SeededModifiableTask>;
  seedHrLifecycleGoalFixture(input?: {
    readonly departmentName?: string;
    readonly blueprintKey?: string;
    readonly agentName?: string;
  }): Promise<SeededHrLifecycleGoalFixture>;
  seedModelsAndMemoryGoalFixture(input?: {
    readonly policyScope?: string;
    readonly scopeRef?: string;
    readonly factKey?: string;
  }): Promise<SeededModelsMemoryGoalFixture>;
  seedEvolutionAndBudgetGoalFixture(input?: {
    readonly capabilitySlug?: string;
    readonly proposalTitle?: string;
    readonly experimentName?: string;
    readonly budgetEnvelopeLabel?: string;
  }): Promise<SeededEvolutionBudgetGoalFixture>;
  revokeToken(rawToken: string): Promise<void>;
  issueFreshFounderToken(): Promise<string>;
  queryApprovalState(approvalId: string): Promise<{
    readonly id: string;
    readonly status: string;
    readonly issuerId: string | null;
  } | null>;
  queryStepResultState(stepResultId: string): Promise<{
    readonly id: string;
    readonly verdict: string | null;
    readonly verifierPrincipalId: string | null;
    readonly verificationNotes: string | null;
  } | null>;
  queryAllowAuditEntries(filter: {
    readonly operation?: string;
    readonly targetType?: string;
    readonly targetId?: string;
    readonly principalId?: string;
  }): Promise<
    readonly {
      readonly operation: string;
      readonly targetType: string;
      readonly targetId: string | null;
      readonly principalId: string | null;
      readonly decision: string;
    }[]
  >;
  close(): Promise<void>;
}

export type ExternalMcpFetchFn = NonNullable<
  ConstructorParameters<typeof ExternalMcpManager>[0]['fetchFn']
>;

export interface StartIsolatedOpcBrowserAppOptions {
  readonly companyName?: string;
  readonly modelGateway?: ModelGatewayPort;
  readonly onToolImageCapture?: (capture: ExternalMcpImageCapture) => void;
  readonly consoleDistDir?: string;
  readonly withIsolatedTestDbImpl?: typeof withIsolatedTestDb;
  readonly qaMcpIsolationPolicy?: QaMcpIsolationPolicy;
  readonly externalMcpFetchFn?: ExternalMcpFetchFn;
}

/**
 * Starts a fully isolated ephemeral OPC OS server + PG16 DB (`withIsolatedTestDb`, never touching `opc_dev`),
 * dedicated QA principals, deterministic `OpcServerBackgroundRuntime` (`autoStart: false`),
 * `ManagedMcpGateway` + `ExternalMcpManager`, and fail-closed loopback allowlist proxy.
 *
 * Always call `handle.close()` (typically in `finally` or `afterAll`) to tear down the server,
 * proxy, MCP transports, temp directories, and drop the ephemeral PG16 database cleanly.
 */
export async function startIsolatedOpcBrowserApp(
  options: StartIsolatedOpcBrowserAppOptions = {},
): Promise<IsolatedOpcBrowserApp> {
  const withIsolatedTestDbImpl = options.withIsolatedTestDbImpl ?? withIsolatedTestDb;
  let releaseDbScope: (() => void) | null = null;
  let readyResolve: ((handle: IsolatedOpcBrowserApp) => void) | null = null;
  let readyReject: ((err: unknown) => void) | null = null;
  let readySettled = false;

  const readyPromise = new Promise<IsolatedOpcBrowserApp>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });

  const resolveReady = (handle: IsolatedOpcBrowserApp): void => {
    if (!readySettled) {
      readySettled = true;
      readyResolve?.(handle);
    }
  };

  const rejectReady = (err: unknown): void => {
    if (!readySettled) {
      readySettled = true;
      readyReject?.(err);
    }
  };

  const dbLifecyclePromise = (async () =>
    await withIsolatedTestDbImpl(REPO_MIGRATIONS_DIR, async (pool) => {
    const tempDir = await mkdtemp(join(tmpdir(), 'opc-browser-qa-'));
    const artifactStore = new LocalArtifactStore(join(tempDir, 'artifacts'));
    const browserProfilesBaseDir = join(tempDir, 'browser-profiles');
    const bus = new CommandBus(pool);
    const mcpGateway = new ManagedMcpGateway();
    const externalMcpManager = new ExternalMcpManager({
      mcpGateway,
      browserProfilesBaseDir,
      ...(options.externalMcpFetchFn !== undefined ? { fetchFn: options.externalMcpFetchFn } : {}),
      ...(options.onToolImageCapture !== undefined
        ? { onToolImageCapture: options.onToolImageCapture }
        : {}),
    });
    const modelGateway = options.modelGateway ?? createDeterministicQaModelGateway();

    let app: OpcFastifyInstance | null = null;
    let proxy: LoopbackAllowlistProxyHandle | null = null;
    let backgroundRuntime: OpcServerBackgroundRuntime | null = null;

    try {
      const companyName = options.companyName ?? 'OPC Browser QA Co';
      const co = await bootstrapCompany(pool, {
        companyName,
        founderName: 'Founder QA',
        t0WorkerName: 'Worker QA',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 12, maxRequests: 12, maxQueued: 24, maxWaitMs: 10_000 },
        idempotencyKey: `qa-boot:${randomUUID()}`,
      });

      const founderToken = co.founderToken!;
      const workerToken = co.t0WorkerToken!;

      // Second human approver for SoD verification
      const approverRes = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `qa-approver:${randomUUID()}`,
        kind: 'human',
        name: 'Approver QA',
        orgId: co.rootOrgId,
        permissions: ['view.query', 'action.approve', 'step.verify', 'task.transition'],
        issueApiToken: true,
      });

      // Dedicated reconciler + usage settler service principal (INV-4 / INV-6)
      const reconcilerRes = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `qa-reconciler:${randomUUID()}`,
        kind: 'service',
        name: 'Reconciler QA',
        orgId: co.rootOrgId,
        permissions: ['action.reconcile', 'usage.settle', 'view.query'],
        issueApiToken: false,
      });

      // Dedicated Founder Desk coordinator service principal for SoD-compliant replanning,
      // HR blueprint authoring, and evolution proposal creation (strictly zero API tokens).
      const coordinatorRes = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `qa-coordinator:${randomUUID()}`,
        kind: 'service',
        name: 'Coordinator QA',
        orgId: co.rootOrgId,
        permissions: ['view.query', 'agent.lifecycle.manage', 'org.request.route'],
        issueApiToken: false,
      });

      // Active operating budget envelope
      const envRes = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `qa-env:${randomUUID()}`,
        accountId: co.budgetAccountId,
        orgId: co.rootOrgId,
        ownerPrincipalId: co.founderPrincipalId,
        label: 'QA Operating Envelope',
        capMicroUsd: nonNegativeMicroUsd(50_000_000n),
      });

      // Active model provider account
      const providerAccountId = randomUUID();
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, providerAccountId, `magpie:${co.companyId}`],
      );

      app = createOpcServer({
        pool,
        bus,
        modelGateway,
        mcpGateway,
        externalMcpManager,
        artifactStore,
        coordinatorPrincipalId: coordinatorRes.result.principalId,
        ...(options.qaMcpIsolationPolicy !== undefined
          ? { qaMcpIsolationPolicy: options.qaMcpIsolationPolicy }
          : {}),
        consoleDistDir: options.consoleDistDir ?? DEFAULT_CONSOLE_DIST_DIR,
        backgroundWorkers: { enabled: false },
      });

      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address() as AddressInfo;
      const port = address.port;
      const origin = `http://127.0.0.1:${port}`;

      proxy = await startLoopbackAllowlistProxy({
        allowedHost: '127.0.0.1',
        allowedPort: port,
      });

      backgroundRuntime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        modelGateway,
        mcpGateway,
        artifactStore,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 6,
        },
      });

      let closed = false;

      const handle: IsolatedOpcBrowserApp = {
        pool,
        bus,
        app,
        backgroundRuntime,
        artifactStore,
        mcpGateway,
        externalMcpManager,
        modelGateway,
        proxy,
        origin,
        port,
        tempDir,
        companyId: co.companyId,
        companyName,
        rootOrgId: co.rootOrgId,
        budgetAccountId: co.budgetAccountId,
        operatingEnvelopeId: envRes.result.envelopeId,
        providerAccountId,
        founderPrincipalId: co.founderPrincipalId,
        founderToken,
        approverPrincipalId: approverRes.result.principalId,
        approverToken: approverRes.result.apiToken!,
        workerPrincipalId: co.t0WorkerPrincipalId,
        workerToken,
        reconcilerPrincipalId: reconcilerRes.result.principalId,
        coordinatorPrincipalId: coordinatorRes.result.principalId,

        tickWorkersOnce: async () => {
          await backgroundRuntime!.tick();
        },

        seedVerifyingTask: async (seed = {}) => {
          const title = seed.title ?? '季度竞品功能复盘';
          const goal = seed.goal ?? '输出竞品核心功能对比表与季度行动清单';
          const stepTitle = seed.stepTitle ?? '汇总竞品功能对比报告';
          const deliverableMarkdown =
            seed.deliverableMarkdown ??
            '# 季度竞品功能复盘报告\n\n## 核心发现\n- 工作台体验清晰度决定业务团队采纳速度。\n- 审批条款展开核对机制有效防止高风险误操作。\n';

          const created = await createTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-verify-task:${randomUUID()}`,
            title,
            goal,
            acceptanceCriteria: ['包含竞品对比结论', '具备明确行动建议'],
            envelopeId: envRes.result.envelopeId,
            steps: [
              {
                stepKey: 'step-1',
                title: stepTitle,
                executionTier: 'T1',
                ...(seed.maxAttempts !== undefined ? { maxRetries: seed.maxAttempts } : {}),
              },
            ],
          });
          await transitionTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-verify-ready:${randomUUID()}`,
            taskId: created.result.taskId,
            expectedVersion: created.result.version,
            targetStatus: 'READY',
          });
          const sId = created.result.steps[0]!.stepId;
          const claimed = await claimStep(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-verify-claim:${randomUUID()}`,
            stepId: sId,
          });
          const blob = await artifactStore.writeContent({
            companyId: co.companyId,
            logicalId: `qa-deliverable-${randomUUID()}`,
            bytes: deliverableMarkdown,
          });
          const regArt = await registerArtifact(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-verify-art:${randomUUID()}`,
            taskId: created.result.taskId,
            stepId: sId,
            runId: claimed.result.runId,
            leaseId: claimed.result.leaseId,
            fencingEpoch: claimed.result.fencingEpoch,
            logicalId: 'qa-report',
            contentHash: blob.contentHash,
            storageRef: blob.storageRef,
            byteLength: BigInt(blob.byteLength),
            mediaType: 'text/markdown',
          });
          const submitted = await submitStepOutcome(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-verify-submit:${randomUUID()}`,
            stepId: sId,
            runId: claimed.result.runId,
            leaseId: claimed.result.leaseId,
            fencingEpoch: claimed.result.fencingEpoch,
            kind: 'submit_result',
            artifactId: regArt.result.artifactId,
            output: {
              summary: '已完成季度竞品功能复盘并生成完整 Markdown 交付物。',
              outputText: deliverableMarkdown,
            },
          });
          const stepResultId =
            submitted.result.kind === 'submit_result' ? submitted.result.stepResultId : '';
          return {
            taskId: created.result.taskId,
            stepId: sId,
            stepResultId,
            artifactId: regArt.result.artifactId,
            title,
          };
        },

        seedMultiVerifyingStepsTask: async (seed = {}) => {
          const title = seed.title ?? '多步骤并行待验收任务';
          const goal = seed.goal ?? '并行输出多个阶段交付物以验证审批队列与侧栏计数一致性';
          const stepTitles = seed.stepTitles ?? [
            '汇总竞品功能对比报告',
            '整理季度定价与渠道分析',
          ];

          const created = await createTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-multi-verify-task:${randomUUID()}`,
            title,
            goal,
            acceptanceCriteria: ['两个并行阶段均输出可读 Markdown 报告', '待审批计数按步骤精确汇总'],
            envelopeId: envRes.result.envelopeId,
            steps: stepTitles.map((stepTitle, idx) => ({
              stepKey: `step-${idx + 1}`,
              title: stepTitle,
              executionTier: 'T1' as const,
              ...(seed.maxAttempts !== undefined ? { maxRetries: seed.maxAttempts } : {}),
            })),
          });
          await transitionTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-multi-verify-ready:${randomUUID()}`,
            taskId: created.result.taskId,
            expectedVersion: created.result.version,
            targetStatus: 'READY',
          });

          const seededSteps: Array<{
            readonly stepId: StepId;
            readonly stepResultId: string;
            readonly artifactId: string;
            readonly title: string;
          }> = [];

          for (let idx = 0; idx < created.result.steps.length; idx += 1) {
            const stepMeta = created.result.steps[idx]!;
            const stepTitle = stepTitles[idx] ?? `阶段交付 ${idx + 1}`;
            const deliverableMarkdown = `# ${stepTitle}\n\n## 核心结论\n- 第 ${idx + 1} 阶段交付已就绪，等待人工核验。\n`;
            const claimed = await claimStep(bus, {
              companyId: co.companyId,
              actorPrincipalId: co.t0WorkerPrincipalId,
              idempotencyKey: `qa-seed-multi-verify-claim-${idx}:${randomUUID()}`,
              stepId: stepMeta.stepId,
            });
            const blob = await artifactStore.writeContent({
              companyId: co.companyId,
              logicalId: `qa-multi-deliverable-${idx + 1}-${randomUUID()}`,
              bytes: deliverableMarkdown,
            });
            const regArt = await registerArtifact(bus, {
              companyId: co.companyId,
              actorPrincipalId: co.t0WorkerPrincipalId,
              idempotencyKey: `qa-seed-multi-verify-art-${idx}:${randomUUID()}`,
              taskId: created.result.taskId,
              stepId: stepMeta.stepId,
              runId: claimed.result.runId,
              leaseId: claimed.result.leaseId,
              fencingEpoch: claimed.result.fencingEpoch,
              logicalId: `qa-report-step-${idx + 1}`,
              contentHash: blob.contentHash,
              storageRef: blob.storageRef,
              byteLength: BigInt(blob.byteLength),
              mediaType: 'text/markdown',
            });
            const submitted = await submitStepOutcome(bus, {
              companyId: co.companyId,
              actorPrincipalId: co.t0WorkerPrincipalId,
              idempotencyKey: `qa-seed-multi-verify-submit-${idx}:${randomUUID()}`,
              stepId: stepMeta.stepId,
              runId: claimed.result.runId,
              leaseId: claimed.result.leaseId,
              fencingEpoch: claimed.result.fencingEpoch,
              kind: 'submit_result',
              artifactId: regArt.result.artifactId,
              output: {
                summary: `已完成「${stepTitle}」并提交 Markdown 交付物。`,
                outputText: deliverableMarkdown,
              },
            });
            const stepResultId =
              submitted.result.kind === 'submit_result' ? submitted.result.stepResultId : '';
            seededSteps.push({
              stepId: stepMeta.stepId,
              stepResultId,
              artifactId: regArt.result.artifactId,
              title: stepTitle,
            });
          }

          return {
            taskId: created.result.taskId,
            title,
            steps: seededSteps,
          };
        },

        seedWaitingUserClarificationTask: async (seed = {}) => {
          const title = seed.title ?? '年度客户增长计划';
          const goal = seed.goal ?? '制定下一季度 B2B 客户增长策略与预算分配';
          const stepTitle = seed.stepTitle ?? '确认目标行业与渠道偏好';
          const created = await createTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-clar-task:${randomUUID()}`,
            title,
            goal,
            acceptanceCriteria: ['明确目标客群', '给出分渠道预算建议'],
            envelopeId: envRes.result.envelopeId,
            steps: [
              { stepKey: 'step-1', title: stepTitle, executionTier: 'T1' },
              {
                stepKey: 'step-2',
                title: '输出季度执行路线图',
                executionTier: 'T1',
                dependsOnStepKeys: ['step-1'],
              },
            ],
          });
          await transitionTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-clar-ready:${randomUUID()}`,
            taskId: created.result.taskId,
            expectedVersion: created.result.version,
            targetStatus: 'READY',
          });
          const sId = created.result.steps[0]!.stepId;
          const claimed = await claimStep(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-clar-claim:${randomUUID()}`,
            stepId: sId,
          });
          const clar = await submitStepOutcome(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-clar-req:${randomUUID()}`,
            taskId: created.result.taskId,
            stepId: sId,
            runId: claimed.result.runId,
            leaseId: claimed.result.leaseId,
            fencingEpoch: claimed.result.fencingEpoch,
            kind: 'request_clarification',
            anchorId: claimed.result.anchorId,
            anchorSequence: claimed.result.anchorSequence,
            question: seed.question ?? '本季度优先聚焦哪一类目标客户群体？',
            rationale: seed.rationale ?? '不同客群对应的内容渠道与预算配比差异较大。',
            options: seed.options ?? ['中大型 SaaS 企业', '开发者工具团队', '出海电商团队'],
            requiredMaterials: ['目标客群优先级说明'],
            resumeHint: '确认后 AI 团队将自动生成对应的渠道策略与季度路线图。',
          });
          const clarificationId =
            clar.result.kind === 'request_clarification' ? clar.result.clarificationId : '';
          return {
            taskId: created.result.taskId,
            stepId: sId,
            clarificationId,
            title,
          };
        },

        seedPendingApprovalAction: async (seed = {}) => {
          const title = seed.taskTitle ?? '外部合作伙伴简报发送';
          const recipient = seed.recipient ?? 'partner-qa@example.invalid';
          const subject = seed.subject ?? 'Q4 竞品调研摘要同步';
          const body =
            seed.body ?? '您好，附件为本季度 AI 协作平台调研要点摘要，请查收并反馈建议。';

          const created = await createTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-appr-task:${randomUUID()}`,
            title,
            goal: '将经审核的调研摘要通过受控邮件能力发送给合作方',
            acceptanceCriteria: ['发送前必须经过人工审批确认'],
            envelopeId: envRes.result.envelopeId,
            steps: [{ stepKey: 'step-1', title: '准备外部邮件发送请求', executionTier: 'T1' }],
          });
          await transitionTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-appr-ready:${randomUUID()}`,
            taskId: created.result.taskId,
            expectedVersion: created.result.version,
            targetStatus: 'READY',
          });
          const sId = created.result.steps[0]!.stepId;
          const claimed = await claimStep(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-appr-claim:${randomUUID()}`,
            stepId: sId,
          });
          const prepared = await prepareAction(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-appr-act:${randomUUID()}`,
            taskId: created.result.taskId,
            stepId: sId,
            runId: claimed.result.runId,
            capabilityRef: 'email.send',
            businessKey: `qa-email:${randomUUID()}`,
            params: {
              targetRef: recipient,
              to: recipient,
              subject,
              body,
            },
            estimatedCostMicroUsd: nonNegativeMicroUsd(10_000n),
            requiresApproval: true,
          });
          return {
            taskId: created.result.taskId,
            stepId: sId,
            actionIntentId: prepared.result.actionIntentId,
            approvalId: prepared.result.approvalId!,
            title,
          };
        },

        seedFailedTask: async (seed = {}) => {
          const title = seed.title ?? '外部数据源采集异常演练';
          const stepTitle = seed.stepTitle ?? '采集第三方公开指标';
          const failureReason =
            seed.failureReason ?? '上游公开数据源暂时不可用，请检查配置后重新发起或调整范围。';

          const created = await createTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-fail-task:${randomUUID()}`,
            title,
            goal: '验证任务执行失败时的清晰反馈与恢复路径',
            acceptanceCriteria: ['失败提示清晰可读，不泄露技术栈'],
            envelopeId: envRes.result.envelopeId,
            steps: [
              {
                stepKey: 'step-1',
                title: stepTitle,
                executionTier: 'T1',
                maxRetries: 0,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-fail-ready:${randomUUID()}`,
            taskId: created.result.taskId,
            expectedVersion: created.result.version,
            targetStatus: 'READY',
          });
          const sId = created.result.steps[0]!.stepId;
          const claimed = await claimStep(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-fail-claim:${randomUUID()}`,
            stepId: sId,
          });
          const submitted = await submitStepOutcome(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.t0WorkerPrincipalId,
            idempotencyKey: `qa-seed-fail-submit:${randomUUID()}`,
            stepId: sId,
            runId: claimed.result.runId,
            leaseId: claimed.result.leaseId,
            fencingEpoch: claimed.result.fencingEpoch,
            kind: 'submit_result',
            output: { summary: '步骤返回不完整结果，等待复核判定。' },
          });
          const stepResultId =
            submitted.result.kind === 'submit_result' ? submitted.result.stepResultId : '';
          await verifyStep(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-fail-verify:${randomUUID()}`,
            stepId: sId,
            verdict: 'FAIL',
            expectedResultId: stepResultId,
            evidenceRef: `qa-fail:${stepResultId}`,
            notes: failureReason,
          });
          return {
            taskId: created.result.taskId,
            stepId: sId,
            title,
          };
        },

        seedLongRunningTaskForModification: async (seed = {}) => {
          const title = seed.title ?? '全国季度渠道复盘专项任务';
          const goal = seed.goal ?? '整理全国主要区域季度渠道转化基线与重点复盘结论';
          const stepTitle = seed.stepTitle ?? '汇总核心区域渠道转化基线';
          const initialStatus = seed.initialStatus ?? 'VERIFYING';

          const created = await createTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-mod-task:${randomUUID()}`,
            title,
            goal,
            acceptanceCriteria: ['完成核心区域基线汇总', '支持按负责人最新要求在线升级计划'],
            envelopeId: envRes.result.envelopeId,
            steps: [{ stepKey: 'step-1', title: stepTitle, executionTier: 'T1' }],
          });
          await transitionTask(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-seed-mod-ready:${randomUUID()}`,
            taskId: created.result.taskId,
            expectedVersion: created.result.version,
            targetStatus: 'READY',
          });
          const sId = created.result.steps[0]!.stepId;

          if (initialStatus === 'VERIFYING') {
            const claimed = await claimStep(bus, {
              companyId: co.companyId,
              actorPrincipalId: co.t0WorkerPrincipalId,
              idempotencyKey: `qa-seed-mod-claim:${randomUUID()}`,
              stepId: sId,
            });
            const baselineMd = `# ${title}\n\n## 第一阶段基线摘要\n- 已完成核心区域渠道转化基线整理，等待负责人复核或补充新区域要求。\n`;
            const blob = await artifactStore.writeContent({
              companyId: co.companyId,
              logicalId: `qa-mod-baseline-${randomUUID()}`,
              bytes: baselineMd,
            });
            const regArt = await registerArtifact(bus, {
              companyId: co.companyId,
              actorPrincipalId: co.t0WorkerPrincipalId,
              idempotencyKey: `qa-seed-mod-art:${randomUUID()}`,
              taskId: created.result.taskId,
              stepId: sId,
              runId: claimed.result.runId,
              leaseId: claimed.result.leaseId,
              fencingEpoch: claimed.result.fencingEpoch,
              logicalId: 'qa-mod-baseline',
              contentHash: blob.contentHash,
              storageRef: blob.storageRef,
              byteLength: BigInt(blob.byteLength),
              mediaType: 'text/markdown',
            });
            await submitStepOutcome(bus, {
              companyId: co.companyId,
              actorPrincipalId: co.t0WorkerPrincipalId,
              idempotencyKey: `qa-seed-mod-submit:${randomUUID()}`,
              stepId: sId,
              runId: claimed.result.runId,
              leaseId: claimed.result.leaseId,
              fencingEpoch: claimed.result.fencingEpoch,
              kind: 'submit_result',
              artifactId: regArt.result.artifactId,
              output: {
                summary: '已完成第一阶段核心区域基线整理，等待确认或追加新要求。',
                outputText: baselineMd,
              },
            });
          }

          const threadId = randomUUID();
          await pool.query(
            `INSERT INTO opc.conversation_thread (
               company_id, id, created_by_principal_id, kind, task_id, title
             ) VALUES ($1, $2, $3, 'task', $4, $5)`,
            [co.companyId, threadId, co.founderPrincipalId, created.result.taskId, title],
          );

          return {
            taskId: created.result.taskId,
            stepId: sId,
            threadId,
            title,
            goal,
            planVersion: 1,
          };
        },

        seedHrLifecycleGoalFixture: async (seed = {}) => {
          const departmentName = seed.departmentName ?? '增长分析部';
          const blueprintKey = seed.blueprintKey ?? 'growth.insight_analyst';
          const agentName = seed.agentName ?? 'QA Lifecycle Agent';

          const childOrg = await createOrganization(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-hr-org:${randomUUID()}`,
            parentOrgId: co.rootOrgId,
            name: departmentName,
            mandate: '负责季度渠道洞察分析与智能体能力编排',
          });

          // ACTIVE agent principal with org.request.route; owned envelope makes it discoverable
          // in OpsAgentsOrgPage's knownAgentIds chips on HrLifecycleTab (zero tokens issued).
          const targetAgent = await createPrincipal(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-hr-agent:${randomUUID()}`,
            kind: 'agent',
            name: agentName,
            orgId: childOrg.result.id,
            agentLifecycle: 'ACTIVE',
            permissions: ['org.request.route', 'view.query'],
            issueApiToken: false,
          });
          await openEnvelope(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-hr-agent-env:${randomUUID()}`,
            accountId: co.budgetAccountId,
            orgId: childOrg.result.id,
            ownerPrincipalId: targetAgent.result.principalId,
            label: `${agentName} Envelope`,
            capMicroUsd: nonNegativeMicroUsd(1_000_000n),
          });

          // Pre-proposed DRAFT blueprint authored by coordinatorPrincipalId (!== founderPrincipalId)
          // so the logged-in founder satisfies M2 SoD (reviewer !== author) with zero extra tokens.
          const proposed = await proposeBlueprint(bus, {
            companyId: co.companyId,
            actorPrincipalId: coordinatorRes.result.principalId,
            idempotencyKey: `qa-hr-bp:${randomUUID()}`,
            blueprintKey,
            homeOrgId: childOrg.result.id,
            roleRef: 'role://growth/insight-analyst',
            missionRef: 'mission://growth/quarterly-insights',
            gapRationale: 'Specialized analyst automates quarterly channel synthesis',
            costComparison: '0',
            requestedGrants: ['view.query'],
            allowedOperations: ['QueryAuthorizedView'],
            touchedDomains: ['growth'],
            trialBudgetCapMicroUsd: nonNegativeMicroUsd(250_000n),
          });

          return {
            departmentOrgId: childOrg.result.id,
            departmentName,
            seededBlueprintId: proposed.result.blueprintId,
            seededBlueprintKey: blueprintKey,
            targetAgentPrincipalId: targetAgent.result.principalId,
            targetAgentName: agentName,
          };
        },

        seedModelsAndMemoryGoalFixture: async (seed = {}) => {
          const policyScope = seed.policyScope ?? 'domain:qa_routing';
          const scopeRef = seed.scopeRef ?? 'company:shared';
          const factKey = seed.factKey ?? 'dedup.threshold';
          const searchQuery = '新闻去重';

          const policyRes = await registerWeightPolicy(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-routing-policy:${randomUUID()}`,
            scope: policyScope,
            mode: 'MANUAL',
            bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
            fixedWeights: { baseline: 6_000, fast_tier: 4_000 },
            baselineCostMicroUsd: microUsd(2_000n),
            explorationCapMicroUsd: microUsd(50_000n),
            cooldownSeconds: 60,
            minSampleSize: 5,
            hysteresisMinGainBps: 200,
            qualityFloorBps: 8_000,
            approvalRef: 'approval:qa-routing-policy-1',
          });

          const embedder = new DeterministicEmbeddingProvider();
          const memoryATitle = '新闻去重相似度阈值 0.85 (Dedup Threshold A)';
          const memoryBTitle = '新闻去重相似度阈值 0.92 (Dedup Threshold B)';

          const propA = await proposeMemory(bus, embedder, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-mem-a:${randomUUID()}`,
            scopeRef,
            factKey,
            purpose: 'ops',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: memoryATitle,
            contentText:
              '新闻去重双语 RAG 检索推荐余弦相似度阈值为 0.85，兼顾召回率与精确度。Bilingual news deduplication cosine threshold is 0.85.',
            sourceRef: 'source://qa/dedup-threshold-a',
          });
          await verifyMemory(bus, {
            companyId: co.companyId,
            actorPrincipalId: approverRes.result.principalId,
            idempotencyKey: `qa-mem-a-verify:${randomUUID()}`,
            memoryId: propA.result.memory.memoryId,
            verdict: 'PASS',
          });
          await promoteMemory(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-mem-a-promote:${randomUUID()}`,
            memoryId: propA.result.memory.memoryId,
          });

          const propB = await proposeMemory(bus, embedder, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-mem-b:${randomUUID()}`,
            scopeRef,
            factKey,
            purpose: 'ops',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: memoryBTitle,
            contentText:
              '新闻去重双语 RAG 检索严格模式余弦相似度阈值为 0.92，优先减少误召回。Bilingual strict news deduplication cosine threshold is 0.92.',
            sourceRef: 'source://qa/dedup-threshold-b',
          });
          await verifyMemory(bus, {
            companyId: co.companyId,
            actorPrincipalId: approverRes.result.principalId,
            idempotencyKey: `qa-mem-b-verify:${randomUUID()}`,
            memoryId: propB.result.memory.memoryId,
            verdict: 'PASS',
          });
          const promB = await promoteMemory(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-mem-b-promote:${randomUUID()}`,
            memoryId: propB.result.memory.memoryId,
          });
          const conflict = promB.result.conflictsDetected[0];
          if (conflict === undefined) {
            throw new Error('Expected open memory_conflict when promoting competing memory B');
          }

          return {
            policyId: policyRes.result.policyId,
            policyScope,
            conflictId: conflict.conflictId,
            memoryIdA: propA.result.memory.memoryId,
            memoryIdB: propB.result.memory.memoryId,
            memoryATitle,
            memoryBTitle,
            scopeRef,
            factKey,
            searchQuery,
          };
        },

        seedEvolutionAndBudgetGoalFixture: async (seed = {}) => {
          const sha256Hex = (text: string): string =>
            createHash('sha256').update(text, 'utf8').digest('hex');

          const targetCapabilitySlug = seed.capabilitySlug ?? 'skills.qa_channel_scoring';
          const proposalTitle = seed.proposalTitle ?? '华东渠道智能评分演进提案 v2';
          const experimentName = seed.experimentName ?? 'QA 渠道评分全成本 A/B/C 对比实验';
          const budgetEnvelopeLabel = seed.budgetEnvelopeLabel ?? 'QA 演进增长专项预算包';

          // Distinct evaluator principal (!== coordinatorPrincipalId && !== founderPrincipalId)
          // to satisfy full 3-domain SoD on decideChangeProposal + guard_change_decision_insert.
          const evaluatorRes = await createPrincipal(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evaluator:${randomUUID()}`,
            kind: 'service',
            name: 'Evaluator QA',
            orgId: co.rootOrgId,
            permissions: ['step.verify', 'view.query'],
            issueApiToken: false,
          });
          const evaluatorPrincipalId = evaluatorRes.result.principalId;

          const v1Hash = sha256Hex(`${targetCapabilitySlug}:v1-baseline`);
          const dsHash = sha256Hex('dataset://qa-channel-scoring-holdout');
          const rubricHash = sha256Hex('rubric://qa-channel-scoring-v1');
          const entryScriptPath = 'skills/qa_channel_scoring/scorer.py';
          const candidateScriptSource = [
            'import json',
            'import sys',
            '',
            'def score_channels(payload):',
            '    return payload',
            '',
            'if __name__ == "__main__":',
            '    sys.exit(0)',
            '',
          ].join('\n');

          // 1. Register, evaluate (PASS), and publish active baseline v1
          const v1Reg = await registerCapabilityVersion(bus, {
            companyId: co.companyId,
            actorPrincipalId: coordinatorRes.result.principalId,
            idempotencyKey: `qa-evo-cap-v1:${randomUUID()}`,
            slug: targetCapabilitySlug,
            kind: 'Skill',
            description: 'Baseline channel scoring skill v1',
            contentHash: v1Hash,
            spec: { version: '1.0.0', mode: 'baseline' },
            worstCaseCostMicroUsd: microUsd(2_000n),
          });
          await recordCapabilityEvaluation(bus, {
            companyId: co.companyId,
            actorPrincipalId: evaluatorPrincipalId,
            idempotencyKey: `qa-evo-eval-v1:${randomUUID()}`,
            capabilityVersionId: v1Reg.result.version.versionId,
            datasetRef: 'dataset://qa-channel-scoring-holdout',
            datasetHash: dsHash,
            rubricHash,
            verdict: 'PASS',
            evidenceRef: 'eval://qa-channel-scoring-v1-pass',
            report: { passRate: 0.9 },
          });
          await publishCapability(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evo-pub-v1:${randomUUID()}`,
            capabilityId: v1Reg.result.capability.capabilityId,
            capabilityVersionId: v1Reg.result.version.versionId,
            targetStatus: 'ACTIVE',
            reason: 'Seed active baseline v1 for Goal K evolution proposal',
          });

          // 2. Propose change by coordinatorPrincipalId, advance DRAFT -> REVIEW via
          //    runSandboxedRdTask (real Trusted Diff Firewall, cost accounting, artifact persistence,
          //    and candidate v2 capability registration), then advance REVIEW -> EXPERIMENT via
          //    verifyChangeCandidate by distinct evaluatorPrincipalId (real 3-domain SoD, evaluation
          //    record, cost cap conservation, version increments, and outbox events).
          const propRes = await proposeChange(bus, {
            companyId: co.companyId,
            actorPrincipalId: coordinatorRes.result.principalId,
            idempotencyKey: `qa-evo-prop:${randomUUID()}`,
            title: proposalTitle,
            targetCapabilitySlug,
            baselineHash: v1Hash,
            touchedPaths: [entryScriptPath],
            trafficCapBps: 2000,
            costCapMicroUsd: microUsd(500_000n),
          });
          const proposalId = propRes.result.proposalId;

          const rdSandboxRunner: SandboxRunnerPort = {
            async run(req: SandboxRunRequest) {
              const rawTaskJson = req.inputFiles?.['task.json'];
              const taskJsonStr =
                rawTaskJson instanceof Uint8Array
                  ? Buffer.from(rawTaskJson).toString('utf8')
                  : typeof rawTaskJson === 'string'
                    ? rawTaskJson
                    : '{}';
              const parsedTask = JSON.parse(taskJsonStr) as {
                readonly taskId?: string;
                readonly clientRequestKey?: string;
              };
              const rawTemplate = req.inputFiles?.['script_template.py'];
              const scriptSource =
                rawTemplate instanceof Uint8Array
                  ? Buffer.from(rawTemplate).toString('utf8')
                  : typeof rawTemplate === 'string'
                    ? rawTemplate
                    : candidateScriptSource;
              const normalizedLines = scriptSource
                .replace(/\r\n/g, '\n')
                .replace(/\n$/, '')
                .split('\n');
              const diffText = [
                `diff --git a/${entryScriptPath} b/${entryScriptPath}`,
                'new file mode 100644',
                '--- /dev/null',
                `+++ b/${entryScriptPath}`,
                `@@ -0,0 +1,${normalizedLines.length} @@`,
                ...normalizedLines.map((line) => `+${line}`),
                '',
              ].join('\n');
              const receipt = {
                status: 'completed',
                clientRequestKey: parsedTask.clientRequestKey ?? req.runId,
                taskId: parsedTask.taskId ?? req.runId,
                summary: `Generated deterministic candidate skill at ${entryScriptPath}`,
                touchedPaths: [entryScriptPath],
                entryScriptPath,
              };
              return {
                runId: req.runId,
                exitCode: 0,
                stdout: '',
                stderr: '',
                timedOut: false,
                durationMs: 12,
                outputs: {
                  [entryScriptPath]: scriptSource,
                  'patch.diff': diffText,
                  'receipt.json': JSON.stringify(receipt),
                },
              };
            },
          };
          const codingRuntime = new SandboxedCodingRuntimeAdapter({
            sandboxRunner: rdSandboxRunner,
            artifactStore,
          });
          const rdRes = await runSandboxedRdTask(
            bus,
            { codingRuntime, artifactStore },
            {
              companyId: co.companyId,
              actorPrincipalId: coordinatorRes.result.principalId,
              idempotencyKey: `qa-evo-rd:${randomUUID()}`,
              proposalId,
              rdClientRequestKey: `qa-evo-rd-req:${randomUUID()}`,
              capabilityKind: 'Skill',
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'script_template.py': candidateScriptSource,
              },
              outputFilePaths: [entryScriptPath, 'patch.diff', 'receipt.json'],
              entryScriptPath,
              rdCostMicroUsd: microUsd(120_000n),
              worstCaseCostMicroUsd: microUsd(1_200n),
            },
          );
          if (rdRes.result.status !== 'completed' || rdRes.result.capability === null) {
            throw new Error(
              `Expected runSandboxedRdTask to complete with candidate capability, got status=${rdRes.result.status} reason=${rdRes.result.reason}`,
            );
          }
          const candidateCapability = rdRes.result.capability;
          const candidateVersionId = candidateCapability.version.versionId;

          const verifySandboxRunner: SandboxRunnerPort = {
            async run(req: SandboxRunRequest) {
              const scriptInput = req.inputFiles?.['script.py'];
              const inputJson = req.inputFiles?.['input.json'];
              if (scriptInput === undefined || inputJson === undefined) {
                return {
                  runId: req.runId,
                  exitCode: 1,
                  stdout: '',
                  stderr: 'Missing required script.py or input.json',
                  timedOut: false,
                  durationMs: 1,
                  outputs: {},
                };
              }
              return {
                runId: req.runId,
                exitCode: 0,
                stdout: '',
                stderr: '',
                timedOut: false,
                durationMs: 15,
                outputs: {
                  'output.json': canonicalizeJson(HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput),
                },
              };
            },
          };
          const verifyRes = await verifyChangeCandidate(
            bus,
            { sandboxRunner: verifySandboxRunner, artifactStore },
            {
              companyId: co.companyId,
              actorPrincipalId: evaluatorPrincipalId,
              idempotencyKey: `qa-evo-verify:${randomUUID()}`,
              proposalId,
              datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
              holdoutItems: HOLDOUT_NEWS_BATCH_V1.items,
              expectedContentSha256: HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
              rubricHash,
              evalCostMicroUsd: microUsd(30_000n),
            },
          );
          if (
            verifyRes.result.verdict !== 'PASS' ||
            verifyRes.result.capabilityVersion.status !== 'EVALUATING' ||
            verifyRes.result.capabilityVersion.lastEvaluationId !==
              verifyRes.result.evaluation.evaluationId
          ) {
            throw new Error(
              `Expected verifyChangeCandidate PASS with EVALUATING candidate v2, got verdict=${verifyRes.result.verdict} versionStatus=${verifyRes.result.capabilityVersion.status} lastEvaluationId=${String(verifyRes.result.capabilityVersion.lastEvaluationId)}`,
            );
          }

          // 3. Assert persisted opc.change_proposal promotion-ready invariants before returning
          const persistedPropRes = await pool.query<{
            readonly status: string;
            readonly proposer_principal_id: string;
            readonly implementer_principal_id: string | null;
            readonly evaluator_principal_id: string | null;
            readonly target_capability_version_id: string | null;
            readonly rd_cost_micro_usd: string;
            readonly eval_cost_micro_usd: string;
            readonly cost_cap_micro_usd: string;
          }>(
            `SELECT status, proposer_principal_id, implementer_principal_id,
                    evaluator_principal_id, target_capability_version_id,
                    rd_cost_micro_usd, eval_cost_micro_usd, cost_cap_micro_usd
             FROM opc.change_proposal
             WHERE company_id = $1 AND id = $2`,
            [co.companyId, proposalId],
          );
          const persistedProp = persistedPropRes.rows[0];
          if (persistedProp === undefined) {
            throw new Error(`Persisted Goal K change_proposal ${proposalId} missing from PostgreSQL`);
          }
          const totalEvolutionCost =
            BigInt(persistedProp.rd_cost_micro_usd) + BigInt(persistedProp.eval_cost_micro_usd);
          const evolutionCostCap = BigInt(persistedProp.cost_cap_micro_usd);
          if (
            persistedProp.status !== 'EXPERIMENT' ||
            persistedProp.proposer_principal_id === co.founderPrincipalId ||
            persistedProp.implementer_principal_id === null ||
            persistedProp.implementer_principal_id === co.founderPrincipalId ||
            persistedProp.evaluator_principal_id === null ||
            persistedProp.evaluator_principal_id === co.founderPrincipalId ||
            persistedProp.evaluator_principal_id === persistedProp.proposer_principal_id ||
            persistedProp.evaluator_principal_id === persistedProp.implementer_principal_id ||
            persistedProp.target_capability_version_id !== candidateVersionId ||
            totalEvolutionCost > evolutionCostCap
          ) {
            throw new Error(
              `Goal K change_proposal ${proposalId} failed promotion-ready invariants: status=${persistedProp.status}, proposer=${persistedProp.proposer_principal_id}, implementer=${String(persistedProp.implementer_principal_id)}, evaluator=${String(persistedProp.evaluator_principal_id)}, founder=${co.founderPrincipalId}, targetCapVer=${String(persistedProp.target_capability_version_id)} (expected ${candidateVersionId}), cost=${totalEvolutionCost.toString()}/${evolutionCostCap.toString()}`,
            );
          }

          // 4. Create controlled A/B/C experiment with baseline + variant arms, frozen assignments,
          //    and recorded outcomes so GET /api/experiments/:id/report returns real report rows
          const baselineArmCode = 'arm-a-baseline';
          const variantArmCode = 'arm-b-candidate';
          const expRes = await createExperiment(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evo-exp:${randomUUID()}`,
            name: experimentName,
            protocolHash: sha256Hex(`protocol:${experimentName}`),
            datasetRef: 'dataset://qa-channel-scoring-holdout',
            holdoutHash: dsHash,
            rubricHash,
            maxAllowedRegressionBps: 200,
            amortizationRuns: 10,
          });
          const expId = expRes.result.experimentId;
          const baseVar = await registerExperimentVariant(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evo-exp-base:${randomUUID()}`,
            experimentId: expId,
            armCode: baselineArmCode,
            role: 'BASELINE',
            namespaceKey: `ns:${expId}:baseline`,
            capabilityId: v1Reg.result.capability.capabilityId,
            capabilityVersionId: v1Reg.result.version.versionId,
            rdCostMicroUsd: microUsd(0n),
            maintenanceCostMicroUsd: microUsd(5_000n),
          });
          const candVar = await registerExperimentVariant(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evo-exp-cand:${randomUUID()}`,
            experimentId: expId,
            armCode: variantArmCode,
            role: 'VARIANT',
            namespaceKey: `ns:${expId}:candidate`,
            capabilityId: candidateCapability.capability.capabilityId,
            capabilityVersionId: candidateVersionId,
            rdCostMicroUsd: microUsd(10_000n),
            maintenanceCostMicroUsd: microUsd(2_000n),
          });
          const assigned = await assignExperimentSamples(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evo-exp-assign:${randomUUID()}`,
            experimentId: expId,
            sampleKeys: ['sample-east-1', 'sample-east-2', 'sample-east-3'],
          });

          const armSpecs = [
            {
              variantId: baseVar.result.variantId,
              namespaceKey: `ns:${expId}:baseline`,
              directCost: microUsd(5_000n),
              durationMs: 260,
            },
            {
              variantId: candVar.result.variantId,
              namespaceKey: `ns:${expId}:candidate`,
              directCost: microUsd(2_200n),
              durationMs: 140,
            },
          ] as const;

          for (const armSpec of armSpecs) {
            const armAssignments = assigned.result.assignments.filter(
              (a) => a.variantId === armSpec.variantId,
            );
            for (let idx = 0; idx < armAssignments.length; idx += 1) {
              const assignment = armAssignments[idx]!;
              const exec = await executeExperimentAssignment(
                bus,
                {
                  armRunner: {
                    executeArm: async () => ({
                      outputBytes: `${armSpec.namespaceKey}:${idx}:ok`,
                      directInferenceMicroUsd: armSpec.directCost,
                      durationMs: armSpec.durationMs,
                    }),
                  },
                  outputEvaluator: {
                    evaluateOutput: () => 'PASS',
                  },
                },
                {
                  companyId: co.companyId,
                  actorPrincipalId: coordinatorRes.result.principalId,
                  idempotencyKey: `qa-evo-exp-exec:${armSpec.variantId}:${idx}:${randomUUID()}`,
                  experimentId: expId,
                  assignmentId: assignment.assignmentId,
                },
              );
              await recordExperimentOutcome(bus, {
                companyId: co.companyId,
                actorPrincipalId: coordinatorRes.result.principalId,
                idempotencyKey: `qa-evo-exp-out:${armSpec.variantId}:${idx}:${randomUUID()}`,
                experimentId: expId,
                variantId: armSpec.variantId,
                assignmentId: assignment.assignmentId,
                executionId: exec.result.executionId,
                namespaceKey: armSpec.namespaceKey,
                verdict: 'PASS',
                directInferenceMicroUsd: armSpec.directCost,
                durationMs: armSpec.durationMs,
              });
            }
          }
          await completeExperiment(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evo-exp-complete:${randomUUID()}`,
            experimentId: expId,
            targetStatus: 'COMPLETED',
          });

          // 5. Open an identifiable active budget envelope for #/ops/governance?subTab=budgets
          const budgetEnv = await openEnvelope(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `qa-evo-budget-env:${randomUUID()}`,
            accountId: co.budgetAccountId,
            orgId: orgId(co.rootOrgId),
            ownerPrincipalId: co.founderPrincipalId,
            label: budgetEnvelopeLabel,
            capMicroUsd: nonNegativeMicroUsd(12_500_000n),
          });

          return {
            evaluatorPrincipalId,
            capabilityId: v1Reg.result.capability.capabilityId,
            targetCapabilitySlug,
            baselineVersionId: v1Reg.result.version.versionId,
            candidateVersionId,
            evaluationId: verifyRes.result.evaluation.evaluationId,
            proposalId,
            proposalTitle,
            baselineHash: v1Hash,
            experimentId: expId,
            experimentName,
            baselineArmCode,
            variantArmCode,
            budgetEnvelopeId: budgetEnv.result.envelopeId,
            budgetEnvelopeLabel,
          };
        },

        revokeToken: async (rawToken: string) => {
          const tokenHash = hashApiToken(rawToken);
          await pool.query(
            `UPDATE opc.api_token
             SET revoked_at = clock_timestamp()
             WHERE company_id = $1 AND token_hash = $2`,
            [co.companyId, tokenHash],
          );
        },

        issueFreshFounderToken: async () => {
          const issued = generateApiToken();
          await pool.query(
            `INSERT INTO opc.api_token (company_id, id, principal_id, label, token_hash)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              co.companyId,
              randomUUID(),
              co.founderPrincipalId,
              `qa-relogin-${randomUUID().slice(0, 8)}`,
              issued.tokenHash,
            ],
          );
          return issued.rawToken;
        },

        queryApprovalState: async (approvalId: string) => {
          const res = await pool.query<{
            readonly id: string;
            readonly status: string;
            readonly issuer_id: string | null;
          }>(
            `SELECT id, status, issuer_id
             FROM opc.approval
             WHERE company_id = $1 AND id = $2`,
            [co.companyId, approvalId],
          );
          const row = res.rows[0];
          if (row === undefined) {
            return null;
          }
          return {
            id: row.id,
            status: row.status,
            issuerId: row.issuer_id,
          };
        },

        queryStepResultState: async (stepResultId: string) => {
          const res = await pool.query<{
            readonly id: string;
            readonly verdict: string | null;
            readonly verifier_principal_id: string | null;
            readonly verification_notes: string | null;
          }>(
            `SELECT id, verdict, verifier_principal_id, verification_notes
             FROM opc.step_result
             WHERE company_id = $1 AND id = $2`,
            [co.companyId, stepResultId],
          );
          const row = res.rows[0];
          if (row === undefined) {
            return null;
          }
          return {
            id: row.id,
            verdict: row.verdict,
            verifierPrincipalId: row.verifier_principal_id,
            verificationNotes: row.verification_notes,
          };
        },

        queryAllowAuditEntries: async (filter) => {
          const clauses = [`company_id = $1`, `decision = 'ALLOW'`];
          const params: unknown[] = [co.companyId];
          if (filter.operation !== undefined) {
            params.push(filter.operation);
            clauses.push(`operation = $${params.length}`);
          }
          if (filter.targetType !== undefined) {
            params.push(filter.targetType);
            clauses.push(`target_type = $${params.length}`);
          }
          if (filter.targetId !== undefined) {
            params.push(filter.targetId);
            clauses.push(`target_id = $${params.length}`);
          }
          if (filter.principalId !== undefined) {
            params.push(filter.principalId);
            clauses.push(`principal_id = $${params.length}`);
          }
          const res = await pool.query<{
            readonly operation: string;
            readonly target_type: string;
            readonly target_id: string | null;
            readonly principal_id: string | null;
            readonly decision: string;
          }>(
            `SELECT operation, target_type, target_id, principal_id, decision
             FROM opc.audit_log
             WHERE ${clauses.join(' AND ')}
             ORDER BY created_at DESC`,
            params,
          );
          return res.rows.map((r) => ({
            operation: r.operation,
            targetType: r.target_type,
            targetId: r.target_id,
            principalId: r.principal_id,
            decision: r.decision,
          }));
        },

        close: async () => {
          if (closed) {
            return;
          }
          closed = true;
          releaseDbScope?.();
          await dbLifecyclePromise;
        },
      };

      const waitUntilClosed = new Promise<void>((res) => {
        releaseDbScope = res;
      });

      resolveReady(handle);
      await waitUntilClosed;
    } catch (err) {
      rejectReady(err);
      throw err;
    } finally {
      await externalMcpManager.closeAll().catch(() => undefined);
      if (backgroundRuntime !== null) {
        await backgroundRuntime.stop().catch(() => undefined);
      }
      if (proxy !== null) {
        await proxy.close().catch(() => undefined);
      }
      if (app !== null) {
        await app.close().catch(() => undefined);
      }
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }))();

  // Forward any pre-ready DB lifecycle rejection (e.g., DB creation / migrations before callback runs)
  // to readyPromise while preserving dbLifecyclePromise for close() and avoiding unhandled rejections.
  dbLifecyclePromise.then(
    () => {
      if (!readySettled) {
        rejectReady(new Error('Isolated test DB lifecycle exited before app became ready'));
      }
    },
    (err: unknown) => {
      if (!readySettled) {
        rejectReady(err);
      }
    },
  );

  return await readyPromise;
}

export async function withIsolatedOpcBrowserApp<T>(
  options: StartIsolatedOpcBrowserAppOptions,
  fn: (app: IsolatedOpcBrowserApp) => Promise<T>,
): Promise<T> {
  const handle = await startIsolatedOpcBrowserApp(options);
  try {
    return await fn(handle);
  } finally {
    await handle.close();
  }
}
