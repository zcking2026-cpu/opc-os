import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  MockMcpServer,
  MockModelProvider,
} from '@opc/gateway';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  leaseId,
  microUsd,
  nonNegativeMicroUsd,
  principalId,
  runId,
  stepId,
  taskId,
  ticketId,
  type CompanyId,
  type LeaseId,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
  type TicketId,
} from '@opc/shared';
import {
  AgentHarness,
  type ExecutionProfileCandidate,
  type KernelClaimStepInput,
  type KernelClaimStepResult,
  type KernelHeartbeatInput,
  type KernelHeartbeatResult,
  type KernelLoadCheckpointInput,
  type KernelMarkTicketHandoffInput,
  type KernelPrepareActionInput,
  type KernelPrepareActionResult,
  type KernelRegisterArtifactInput,
  type KernelRegisterArtifactResult,
  type KernelRegisterWaitInput,
  type KernelRegisterWaitResult,
  type KernelReleaseOrObserveTicketInput,
  type KernelReleaseOrObserveTicketResult,
  type KernelRequestGatewaySlotInput,
  type KernelRequestGatewaySlotResult,
  type KernelSaveCheckpointInput,
  type KernelSaveCheckpointResult,
  type KernelStepCheckpointView,
  type KernelSubmitStepResultInput,
  type KernelSubmitStepResultOutput,
  type RuntimeKernelPort,
} from '../src/index.js';

interface InMemoryKernelState {
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly executionTier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
  readonly capabilityRef: string | null;
  readonly stepInput: Record<string, unknown>;
  readonly checkpoints: KernelStepCheckpointView[];
  readonly preparedActions: KernelPrepareActionInput[];
  readonly registeredArtifacts: KernelRegisterArtifactInput[];
  readonly submittedResults: KernelSubmitStepResultInput[];
  readonly waitRegistrations: KernelRegisterWaitInput[];
  readonly slotRequests: KernelRequestGatewaySlotInput[];
  readonly handoffs: KernelMarkTicketHandoffInput[];
  readonly ticketReleases: KernelReleaseOrObserveTicketInput[];
  readonly heartbeats: KernelHeartbeatInput[];
  fencingEpoch: number;
  leaseActive: boolean;
  currentLeaseId: LeaseId | null;
  currentRunId: RunId | null;
  nextSlotState: 'RESERVED' | 'QUEUED';
}

function createInMemoryKernel(
  overrides: Partial<
    Pick<
      InMemoryKernelState,
      'executionTier' | 'capabilityRef' | 'stepInput' | 'nextSlotState'
    >
  > = {},
): { readonly kernel: RuntimeKernelPort; readonly state: InMemoryKernelState } {
  const cid = companyId(randomUUID());
  const tid = taskId(randomUUID());
  const sid = stepId(randomUUID());

  const state: InMemoryKernelState = {
    companyId: cid,
    taskId: tid,
    stepId: sid,
    executionTier: overrides.executionTier ?? 'T2',
    capabilityRef: overrides.capabilityRef ?? null,
    stepInput: overrides.stepInput ?? { prompt: 'process task' },
    checkpoints: [],
    preparedActions: [],
    registeredArtifacts: [],
    submittedResults: [],
    waitRegistrations: [],
    slotRequests: [],
    handoffs: [],
    ticketReleases: [],
    heartbeats: [],
    fencingEpoch: 0,
    leaseActive: false,
    currentLeaseId: null,
    currentRunId: null,
    nextSlotState: overrides.nextSlotState ?? 'RESERVED',
  };

  let ticketSeq = 0;

  const kernel: RuntimeKernelPort = {
    async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
      state.fencingEpoch += 1;
      const rid = runId(randomUUID());
      const lid = leaseId(randomUUID());
      state.currentRunId = rid;
      state.currentLeaseId = lid;
      state.leaseActive = true;
      const latest = state.checkpoints.at(-1) ?? null;
      return {
        companyId: input.companyId,
        taskId: state.taskId,
        stepId: input.stepId,
        runId: rid,
        leaseId: lid,
        anchorId: randomUUID(),
        anchorSequence: String(state.fencingEpoch),
        fencingEpoch: state.fencingEpoch,
        stopEpoch: 0,
        recoveryEpoch: 0,
        attemptNo: state.fencingEpoch,
        stepStatus: 'RUNNING',
        runStatus: 'RUNNING',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        executionTier: state.executionTier,
        capabilityRef: state.capabilityRef,
        stepInput: state.stepInput,
        latestCheckpoint: latest,
      };
    },

    async loadLatestCheckpoint(
      _input: KernelLoadCheckpointInput,
    ): Promise<KernelStepCheckpointView | null> {
      return state.checkpoints.at(-1) ?? null;
    },

    async saveCheckpoint(input: KernelSaveCheckpointInput): Promise<KernelSaveCheckpointResult> {
      const seqNo = String(state.checkpoints.length + 1);
      const cp: KernelStepCheckpointView = {
        checkpointId: randomUUID(),
        taskId: input.taskId ?? state.taskId,
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        seqNo,
        payload: structuredClone(input.payload),
        artifactId: input.artifactId ?? null,
        createdAt: new Date().toISOString(),
      };
      state.checkpoints.push(cp);
      return {
        checkpointId: cp.checkpointId,
        seqNo: cp.seqNo,
        artifactId: cp.artifactId,
        createdAt: cp.createdAt,
      };
    },

    async heartbeat(input: KernelHeartbeatInput): Promise<KernelHeartbeatResult> {
      state.heartbeats.push(input);
      return {
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        lastHeartbeatAt: new Date().toISOString(),
      };
    },

    async registerWait(input: KernelRegisterWaitInput): Promise<KernelRegisterWaitResult> {
      state.waitRegistrations.push(input);
      state.leaseActive = false;
      return {
        waitId: randomUUID(),
        waitState: 'PENDING',
        stepStatus: 'WAITING',
        runStatus: 'WAITING',
        wokenImmediately: false,
        matchedEventId: null,
        checkpointId: state.checkpoints.at(-1)?.checkpointId ?? null,
      };
    },

    async submitStepResult(
      input: KernelSubmitStepResultInput,
    ): Promise<KernelSubmitStepResultOutput> {
      state.submittedResults.push(input);
      state.leaseActive = false;
      return {
        stepResultId: randomUUID(),
        verdict: 'PENDING',
        stepStatus: 'VERIFYING',
        taskStatus: 'VERIFYING',
        artifactId: input.artifactId ?? null,
      };
    },

    async requestGatewaySlot(
      input: KernelRequestGatewaySlotInput,
    ): Promise<KernelRequestGatewaySlotResult> {
      state.slotRequests.push(input);
      ticketSeq += 1;
      const tid: TicketId = ticketId(randomUUID());
      const now = new Date().toISOString();
      const later = new Date(Date.now() + 30_000).toISOString();
      if (state.nextSlotState === 'QUEUED') {
        return {
          ticketId: tid,
          state: 'QUEUED',
          queueSeq: String(ticketSeq),
          expiresAtIso: later,
          admittedAtIso: null,
          dispatchExpiresAtIso: null,
        };
      }
      return {
        ticketId: tid,
        state: 'RESERVED',
        queueSeq: String(ticketSeq),
        expiresAtIso: later,
        admittedAtIso: now,
        dispatchExpiresAtIso: later,
      };
    },

    async markTicketHandoff(
      input: KernelMarkTicketHandoffInput,
    ): Promise<{ readonly ticketId: TicketId; readonly state: 'HANDOFF_MARKED' }> {
      state.handoffs.push(input);
      return {
        ticketId: input.ticketId,
        state: 'HANDOFF_MARKED',
      };
    },

    async releaseOrObserveTicket(
      input: KernelReleaseOrObserveTicketInput,
    ): Promise<KernelReleaseOrObserveTicketResult> {
      state.ticketReleases.push(input);
      return {
        ticketId: input.ticketId,
        state: input.outcome,
      };
    },

    async prepareAction(input: KernelPrepareActionInput): Promise<KernelPrepareActionResult> {
      state.preparedActions.push(input);
      const normalizedParams: Record<string, unknown> =
        input.targetRef !== undefined && input.params['targetRef'] === undefined
          ? { ...input.params, targetRef: input.targetRef }
          : input.params;
      const paramsHash = createHash('sha256')
        .update(canonicalizeJson(normalizedParams), 'utf8')
        .digest('hex');
      const requiresApproval = input.requiresApproval !== false;
      return {
        actionIntentId: randomUUID() as KernelPrepareActionResult['actionIntentId'],
        status: 'PREPARED',
        paramsHash,
        requiresApproval,
        approvalId: requiresApproval
          ? (randomUUID() as KernelPrepareActionResult['approvalId'])
          : null,
        approvalExpiresAt: requiresApproval ? new Date(Date.now() + 3_600_000).toISOString() : null,
      };
    },

    async registerArtifact(
      input: KernelRegisterArtifactInput,
    ): Promise<KernelRegisterArtifactResult> {
      state.registeredArtifacts.push(input);
      return {
        artifactId: randomUUID(),
        version: state.registeredArtifacts.length,
        contentHash: input.contentHash,
        storageRef: input.storageRef,
        byteLength: String(input.byteLength),
      };
    },
  };

  return { kernel, state };
}

const DEFAULT_PROFILES: readonly ExecutionProfileCandidate[] = [
  {
    profileId: 't0-local-mcp',
    supportedTiers: ['T0'],
    modelId: null,
    providerId: null,
    dataRegions: ['us-east-1'],
    capabilities: ['text.dedupe_lines'],
    maxSensitivity: 'restricted',
    qualityScore: 100,
    expectedLatencyMs: 20,
    expectedModelCostMicroUsd: microUsd(0n),
  },
  {
    profileId: 't2-mock-model',
    supportedTiers: ['T1', 'T2', 'T3'],
    modelId: 'mock-model-v1',
    providerId: 'mock-provider',
    dataRegions: ['us-east-1'],
    capabilities: ['streaming', 'json_mode', 'tool_calls'],
    maxSensitivity: 'confidential',
    qualityScore: 85,
    expectedLatencyMs: 200,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(100n),
  },
];

async function startLoopbackChatServer(
  responses: readonly string[],
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  let idx = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      const text = responses[idx] ?? responses.at(-1) ?? '{}';
      idx += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ id: String(idx), choices: [{ delta: { content: text } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          id: String(idx),
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

describe('AgentHarness', () => {
  const tempDirs: string[] = [];
  const serverClosers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const close of serverClosers.splice(0)) {
      await close();
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('executes T0 deterministic step (text.dedupe_lines) with 0 LLM calls and verified SHA-256 artifact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-t0-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({
      executionTier: 'T0',
      capabilityRef: 'text.dedupe_lines',
      stepInput: { text: 'alpha\nbeta\nalpha\ngamma\n' },
    });

    const modelGateway = new MockModelProvider();
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    const actorId: PrincipalId = principalId(randomUUID());
    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      constitutionPolicy: 'Follow OPC policy.',
      goalAcceptance: 'Dedupe lines.',
      taskContract: 'Run text.dedupe_lines.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(0n),
    });

    expect(result.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(modelGateway.getCalls()).toHaveLength(0);
    expect(state.slotRequests).toHaveLength(0);
    expect(mcpGateway.getCalls()).toHaveLength(1);
    expect(state.registeredArtifacts).toHaveLength(1);
    expect(state.submittedResults).toHaveLength(1);

    if (result.status === 'SUBMITTED_FOR_VERIFICATION') {
      expect(result.modelCalls).toBe(0);
      expect(result.totalModelCostMicroUsd).toBe(0n);
      const verifiedBytes = await artifactStore.readVerified(result.storageRef, result.contentHash);
      const parsedOutput = JSON.parse(Buffer.from(verifiedBytes).toString('utf8')) as {
        text: string;
        removedCount: number;
      };
      expect(parsedOutput).toEqual({
        text: 'alpha\nbeta\ngamma\n',
        removedCount: 1,
      });
    }
  });

  it('executes T2 model-driven task through quota tickets (request -> handoff -> release) and streaming provider', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-t2-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({
      executionTier: 'T2',
      stepInput: { rawLines: 'one\ntwo\none\n' },
    });

    const server = await startLoopbackChatServer([
      JSON.stringify({
        type: 'call_tool',
        toolName: 'text.dedupe_lines',
        args: { text: 'one\ntwo\none\n' },
      }),
      JSON.stringify({
        type: 'complete',
        outputText: 'one\ntwo\n',
        summary: 'Deduplicated lines via MCP tool.',
      }),
    ]);
    serverClosers.push(server.close);

    const modelGateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      defaultModel: 'mock-model-v1',
      pricingByModel: {
        'mock-model-v1': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 2_000_000n,
        },
      },
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow OPC policy.',
      goalAcceptance: 'Dedupe and summarize.',
      taskContract: 'Use text.dedupe_lines then complete.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      requiredCapabilities: ['streaming', 'json_mode'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(result.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.slotRequests).toHaveLength(2);
    expect(state.handoffs).toHaveLength(2);
    expect(state.ticketReleases).toHaveLength(2);
    expect(state.ticketReleases.every((r) => r.outcome === 'RELEASED')).toBe(true);
    expect(mcpGateway.getCalls()).toHaveLength(1);
    expect(state.submittedResults).toHaveLength(1);

    if (result.status === 'SUBMITTED_FOR_VERIFICATION') {
      expect(result.modelCalls).toBe(2);
      // Each call: 20 input @ 1M/1M = 20n, 10 output @ 2M/1M = 20n => 40n per call => 80n total
      expect(result.totalModelCostMicroUsd).toBe(80n);
      const verified = await artifactStore.readVerified(result.storageRef, result.contentHash);
      expect(Buffer.from(verified).toString('utf8')).toBe('one\ntwo\n');
    }
  });

  it('parks cleanly on QUEUED gateway slot (WAITING_QUOTA) without holding execution lease', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-quota-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({
      executionTier: 'T2',
      nextSlotState: 'QUEUED',
    });

    const modelGateway = new MockModelProvider();
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(result.status).toBe('WAITING_QUOTA');
    expect(modelGateway.getCalls()).toHaveLength(0);
    expect(state.leaseActive).toBe(false);
    expect(state.checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(state.waitRegistrations).toHaveLength(1);
    expect(state.waitRegistrations[0]?.waitKind).toBe('EVENT');
    expect(state.waitRegistrations[0]?.matchEventType).toBe('quota.request_ready');
    if (result.status === 'WAITING_QUOTA') {
      expect(state.waitRegistrations[0]?.matchCorrelationKey).toBe(result.ticketId);
    }
  });

  it('parks cleanly on prepare_action requiring approval (WAITING_APPROVAL)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-approval-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'prepare_action',
              capabilityRef: 'webhook.dispatch',
              businessKey: 'bk-approval-1',
              targetRef: 'https://hooks.example.invalid/notify',
              params: { message: 'deploy' },
              requiresApproval: true,
            }),
          ],
        },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Prepare webhook action.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(result.status).toBe('WAITING_APPROVAL');
    expect(state.preparedActions).toHaveLength(1);
    expect(state.waitRegistrations).toHaveLength(1);
    expect(state.waitRegistrations[0]?.matchEventType).toBe('action.approved');
    expect(state.leaseActive).toBe(false);
    if (result.status === 'WAITING_APPROVAL') {
      expect(state.waitRegistrations[0]?.matchCorrelationKey).toBe(result.actionIntentId);
      expect(result.approvalId).not.toBeNull();
    }
  });

  it('halts runaway identical tool call loop deterministically (HALTED_LOOP)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-loop-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const repeatedDecision = JSON.stringify({
      type: 'call_tool',
      toolName: 'text.dedupe_lines',
      args: { text: 'dup\ndup\n' },
    });

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        { chunks: [repeatedDecision] },
        { chunks: [repeatedDecision] },
        { chunks: [repeatedDecision] },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Avoid loops.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(result.status).toBe('HALTED_LOOP');
    if (result.status === 'HALTED_LOOP') {
      expect(result.reason).toBe('IDENTICAL_CONSECUTIVE_LOOP');
    }
    // 3rd call was intercepted BEFORE executing the tool a 3rd time
    expect(mcpGateway.getCalls()).toHaveLength(2);
    expect(state.checkpoints.length).toBeGreaterThanOrEqual(3);
  });

  it('marks ticket UNKNOWN on mid-stream transport drop (UNKNOWN_EXTERNAL_EFFECT)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-unknown-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const modelGateway = new MockModelProvider({
      faultMode: 'drop_mid_stream',
      chunks: ['{"type":"complete"', ',"outputText":"partial"}'],
      dropAfterChunks: 1,
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    let caught: unknown;
    try {
      await harness.executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
    expect(state.handoffs).toHaveLength(1);
    expect(state.ticketReleases).toHaveLength(1);
    expect(state.ticketReleases[0]?.outcome).toBe('UNKNOWN');
    expect(state.checkpoints.length).toBeGreaterThanOrEqual(1);
  });

  it('resumes cleanly from Checkpoint after simulated worker crash without re-executing an already-prepared action', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-crash-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const actorId = principalId(randomUUID());
    const preparePayload = {
      type: 'prepare_action',
      capabilityRef: 'webhook.dispatch',
      businessKey: 'bk-idempotent-1',
      targetRef: 'https://hooks.example.invalid/notify',
      params: { status: 'ready' },
      requiresApproval: false,
    };

    // Worker 1: prepares action once, saves checkpoint, then crashes mid-stream on iteration 2
    const worker1Model = new MockModelProvider({
      scriptedResponses: [
        { chunks: [JSON.stringify(preparePayload)], costMicroUsd: nonNegativeMicroUsd(150n) },
        { faultMode: 'drop_mid_stream', chunks: ['partial'], dropAfterChunks: 1 },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness1 = new AgentHarness({
      kernel,
      modelGateway: worker1Model,
      mcpGateway,
      artifactStore,
      unattendedActionCapabilities: ['webhook.dispatch'],
    });

    await expect(
      harness1.executeStep({
        companyId: state.companyId,
        actorPrincipalId: actorId,
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Send webhook and complete.',
        taskContract: 'Prepare action once then complete.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toThrow(/dropped/i);

    expect(state.preparedActions).toHaveLength(1);
    expect(state.checkpoints.length).toBeGreaterThanOrEqual(1);

    // Worker 2: resumes from checkpoint; even if model re-emits the same prepare_action,
    // AgentHarness skips re-executing prepareAction and proceeds to complete.
    const worker2Model = new MockModelProvider({
      scriptedResponses: [
        { chunks: [JSON.stringify(preparePayload)], costMicroUsd: nonNegativeMicroUsd(100n) },
        {
          chunks: [
            JSON.stringify({
              type: 'complete',
              outputText: 'action confirmed and finished',
              summary: 'Completed after crash recovery.',
            }),
          ],
          costMicroUsd: nonNegativeMicroUsd(120n),
        },
      ],
    });
    const harness2 = new AgentHarness({
      kernel,
      modelGateway: worker2Model,
      mcpGateway,
      artifactStore,
      unattendedActionCapabilities: ['webhook.dispatch'],
    });

    const resumed = await harness2.executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Send webhook and complete.',
      taskContract: 'Prepare action once then complete.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resumed.status).toBe('SUBMITTED_FOR_VERIFICATION');
    // Crucial: prepareAction was NEVER called a second time!
    expect(state.preparedActions).toHaveLength(1);
    expect(state.submittedResults).toHaveLength(1);
    if (resumed.status === 'SUBMITTED_FOR_VERIFICATION') {
      // Accumulated cost from worker 1 (150n) + worker 2 (100n + 120n) = 370n
      expect(resumed.totalModelCostMicroUsd).toBe(370n);
      expect(resumed.modelCalls).toBe(3);
    }
  });

  it('handles AbortSignal cleanly between iterations by saving a checkpoint before exiting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-abort-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const controller = new AbortController();

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'call_tool',
              toolName: 'text.dedupe_lines',
              args: { text: 'x\nx\n' },
            }),
          ],
        },
      ],
    });

    const mcpGateway = new MockMcpServer({
      additionalTools: [],
    });
    const originalCallTool = mcpGateway.callTool.bind(mcpGateway);
    const wrappedMcp = {
      listTools: () => mcpGateway.listTools(),
      callTool: async (req: Parameters<typeof originalCallTool>[0], sig?: AbortSignal) => {
        const res = await originalCallTool(req, sig);
        // Trigger abort right after iteration 0 tool completes (between iterations 0 and 1)
        controller.abort('operator_paused');
        return res;
      },
    };

    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway: wrappedMcp,
      artifactStore,
    });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      signal: controller.signal,
    });

    expect(result.status).toBe('ABORTED');
    expect(state.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(modelGateway.getCalls()).toHaveLength(1);
  });

  it('repairs malformed JSON responses through quota tickets and succeeds within maxRepairRetries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-repair-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        { faultMode: 'malformed_json', costMicroUsd: nonNegativeMicroUsd(40n) },
        {
          chunks: [
            JSON.stringify({
              type: 'complete',
              outputText: 'repaired output',
              summary: 'Repaired on retry.',
            }),
          ],
          costMicroUsd: nonNegativeMicroUsd(60n),
        },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({ kernel, modelGateway, mcpGateway, artifactStore });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(result.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.slotRequests).toHaveLength(2);
    expect(state.ticketReleases).toHaveLength(2);
    if (result.status === 'SUBMITTED_FOR_VERIFICATION') {
      expect(result.modelCalls).toBe(2);
      expect(result.totalModelCostMicroUsd).toBe(100n);
    }
  });

  it('resumes cleanly from WAITING_QUOTA using promoted pendingQuotaTicketId', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-quota-resume-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({
      executionTier: 'T2',
      nextSlotState: 'QUEUED',
    });
    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'complete',
              outputText: 'after quota wait',
              summary: 'Done after quota.',
            }),
          ],
          costMicroUsd: nonNegativeMicroUsd(75n),
        },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({ kernel, modelGateway, mcpGateway, artifactStore });
    const actorId = principalId(randomUUID());

    const parked = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(parked.status).toBe('WAITING_QUOTA');
    expect(state.slotRequests).toHaveLength(1);

    // Resume after quota.request_ready promotes the queued ticket
    const resumed = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resumed.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.slotRequests).toHaveLength(1); // Reused promoted pendingQuotaTicketId!
    expect(state.handoffs).toHaveLength(1);
    if (parked.status === 'WAITING_QUOTA') {
      expect(state.handoffs[0]?.ticketId).toBe(parked.ticketId);
    }
  });

  it('halts A -> B -> A -> B oscillation deterministically with OSCILLATING_2_CYCLE_LOOP', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-osc-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const callA = JSON.stringify({
      type: 'call_tool',
      toolName: 'text.dedupe_lines',
      args: { text: 'alpha\n' },
    });
    const callB = JSON.stringify({
      type: 'call_tool',
      toolName: 'text.dedupe_lines',
      args: { text: 'beta\n' },
    });

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        { chunks: [callA] },
        { chunks: [callB] },
        { chunks: [callA] },
        { chunks: [callB] },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({ kernel, modelGateway, mcpGateway, artifactStore });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Avoid oscillation.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(result.status).toBe('HALTED_LOOP');
    if (result.status === 'HALTED_LOOP') {
      expect(result.reason).toBe('OSCILLATING_2_CYCLE_LOOP');
    }
    expect(mcpGateway.getCalls()).toHaveLength(3);
  });

  it('fails closed with BUDGET_EXCEEDED before starting an over-budget model call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-budget-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'call_tool',
              toolName: 'text.dedupe_lines',
              args: { text: 'a\na\n' },
            }),
          ],
          costMicroUsd: nonNegativeMicroUsd(250n),
        },
        {
          chunks: [
            JSON.stringify({
              type: 'complete',
              outputText: 'should not run',
              summary: 'over budget',
            }),
          ],
          costMicroUsd: nonNegativeMicroUsd(100n),
        },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({ kernel, modelGateway, mcpGateway, artifactStore });

    let caught: unknown;
    try {
      await harness.executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Budget test.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(200n),
      });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('BUDGET_EXCEEDED');
    expect(modelGateway.getCalls()).toHaveLength(1);
  });

  it('propagates releaseOrObserveTicket errors after a successful stream without double-releasing and omits actorPrincipalId unless reconcilerPrincipalId is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-release-err-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const releaseCalls: KernelReleaseOrObserveTicketInput[] = [];
    const failingKernel: RuntimeKernelPort = {
      ...kernel,
      async releaseOrObserveTicket(
        input: KernelReleaseOrObserveTicketInput,
      ): Promise<KernelReleaseOrObserveTicketResult> {
        releaseCalls.push(input);
        throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', 'Transient or SoD release failure');
      },
    };

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'complete',
              outputText: 'done',
              summary: 'Done.',
            }),
          ],
        },
      ],
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel: failingKernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    const producerId = principalId(randomUUID());
    let caught: unknown;
    try {
      await harness.executeStep({
        companyId: state.companyId,
        actorPrincipalId: producerId,
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Release error test.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0]?.outcome).toBe('RELEASED');
    expect('actorPrincipalId' in (releaseCalls[0] ?? {})).toBe(false);

    // Also verify explicit reconcilerPrincipalId is forwarded when supplied
    const reconcilerId = principalId(randomUUID());
    const { kernel: okKernel, state: okState } = createInMemoryKernel({ executionTier: 'T2' });
    const okHarness = new AgentHarness({
      kernel: okKernel,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'complete',
                outputText: 'ok',
                summary: 'Done.',
              }),
            ],
          },
        ],
      }),
      mcpGateway,
      artifactStore,
    });
    const okRes = await okHarness.executeStep({
      companyId: okState.companyId,
      actorPrincipalId: producerId,
      reconcilerPrincipalId: reconcilerId,
      stepId: okState.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Explicit reconciler.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });
    expect(okRes.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(okState.ticketReleases).toHaveLength(1);
    expect(okState.ticketReleases[0]?.actorPrincipalId).toBe(reconcilerId);
  });

  it('propagates FENCING_EPOCH_STALE and COMPANY_STOPPED on resumed pendingQuotaTicketId handoff without calling requestGatewaySlot, while falling back on INVALID_STATE_TRANSITION', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-handoff-err-'));
    tempDirs.push(dir);

    for (const errorCode of ['FENCING_EPOCH_STALE', 'COMPANY_STOPPED'] as const) {
      const { kernel, state } = createInMemoryKernel({
        executionTier: 'T2',
        nextSlotState: 'QUEUED',
      });
      const mcpGateway = new MockMcpServer();
      const artifactStore = new LocalArtifactStore(dir);
      const actorId = principalId(randomUUID());

      const parked = await new AgentHarness({
        kernel,
        modelGateway: new MockModelProvider(),
        mcpGateway,
        artifactStore,
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: actorId,
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Park quota.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });
      expect(parked.status).toBe('WAITING_QUOTA');
      expect(state.slotRequests).toHaveLength(1);

      const fencedKernel: RuntimeKernelPort = {
        ...kernel,
        async markTicketHandoff() {
          throw new OpcError(errorCode, `Simulated ${errorCode}`);
        },
      };

      let caught: unknown;
      try {
        await new AgentHarness({
          kernel: fencedKernel,
          modelGateway: new MockModelProvider(),
          mcpGateway,
          artifactStore,
        }).executeStep({
          companyId: state.companyId,
          actorPrincipalId: actorId,
          stepId: state.stepId,
          constitutionPolicy: 'Follow policy.',
          goalAcceptance: 'Goal.',
          taskContract: 'Resume fenced.',
          profileCandidates: DEFAULT_PROFILES,
          allowedDataRegions: ['us-east-1'],
          dataSensitivity: 'internal',
          minQualityScore: 80,
          remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
        });
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpcError);
      expect((caught as OpcError).code).toBe(errorCode);
      expect(state.slotRequests).toHaveLength(1); // ZERO new requestGatewaySlot calls
    }

    // Now verify INVALID_STATE_TRANSITION cleanly falls back to requesting a fresh slot
    const { kernel, state } = createInMemoryKernel({
      executionTier: 'T2',
      nextSlotState: 'QUEUED',
    });
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);
    const actorId = principalId(randomUUID());

    const parked = await new AgentHarness({
      kernel,
      modelGateway: new MockModelProvider(),
      mcpGateway,
      artifactStore,
    }).executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Park quota.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });
    expect(parked.status).toBe('WAITING_QUOTA');

    state.nextSlotState = 'RESERVED';
    let firstHandoffAttempt = true;
    const fallbackKernel: RuntimeKernelPort = {
      ...kernel,
      async markTicketHandoff(input: KernelMarkTicketHandoffInput) {
        if (firstHandoffAttempt) {
          firstHandoffAttempt = false;
          throw new OpcError('INVALID_STATE_TRANSITION', 'Promoted ticket dispatch expired');
        }
        return await kernel.markTicketHandoff(input);
      },
    };

    const resumed = await new AgentHarness({
      kernel: fallbackKernel,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'complete',
                outputText: 'fresh slot success',
                summary: 'Recovered expired ticket.',
              }),
            ],
          },
        ],
      }),
      mcpGateway,
      artifactStore,
    }).executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Fallback fresh slot.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resumed.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.slotRequests).toHaveLength(2);
    expect(state.handoffs).toHaveLength(1);
  });

  it('continues checkpointSeq, slotSeq, and heartbeatSeq monotonically across claimIdempotencyKey replay without idempotency collisions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-seq-replay-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const claimCache = new Map<string, KernelClaimStepResult>();
    const receipts = new Map<string, string>();
    const checkpointKeys: string[] = [];
    const slotKeys: string[] = [];
    const heartbeatKeys: string[] = [];

    const recordUniqueReceipt = (op: string, key: string, payload: unknown): void => {
      const composite = `${op}:${key}`;
      const serialized = JSON.stringify(payload);
      const prev = receipts.get(composite);
      if (prev !== undefined) {
        throw new OpcError(
          'IDEMPOTENCY_CONFLICT',
          `Duplicate ${op} idempotencyKey "${key}" detected on replay`,
        );
      }
      receipts.set(composite, serialized);
    };

    const replayKernel: RuntimeKernelPort = {
      ...kernel,
      async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
        const cached = claimCache.get(input.idempotencyKey);
        if (cached !== undefined) {
          return {
            ...cached,
            latestCheckpoint: state.checkpoints.at(-1) ?? null,
          };
        }
        const claimed = await kernel.claimStep(input);
        claimCache.set(input.idempotencyKey, claimed);
        return claimed;
      },
      async saveCheckpoint(input: KernelSaveCheckpointInput): Promise<KernelSaveCheckpointResult> {
        recordUniqueReceipt('saveCheckpoint', input.idempotencyKey, input.payload);
        checkpointKeys.push(input.idempotencyKey);
        return await kernel.saveCheckpoint(input);
      },
      async requestGatewaySlot(
        input: KernelRequestGatewaySlotInput,
      ): Promise<KernelRequestGatewaySlotResult> {
        recordUniqueReceipt('requestGatewaySlot', input.idempotencyKey, input.payload ?? null);
        slotKeys.push(input.idempotencyKey);
        return await kernel.requestGatewaySlot(input);
      },
      async heartbeat(input: KernelHeartbeatInput): Promise<KernelHeartbeatResult> {
        recordUniqueReceipt('heartbeat', input.idempotencyKey, {
          runId: input.runId,
          fencingEpoch: input.fencingEpoch,
        });
        heartbeatKeys.push(input.idempotencyKey);
        return await kernel.heartbeat(input);
      },
    };

    const actorId = principalId(randomUUID());
    const claimKey = 'stable-claim-idempotency-key';
    const mcpGateway = new MockMcpServer();
    const artifactStore = new LocalArtifactStore(dir);

    // Run 1: iter 0 succeeds (call_tool -> checkpoint #1), iter 1 sends heartbeat #1 + slot #2 then drops mid-stream (checkpoint #2).
    const harness1 = new AgentHarness({
      kernel: replayKernel,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'call_tool',
                toolName: 'text.dedupe_lines',
                args: { text: 'a\na\n' },
              }),
            ],
          },
          {
            faultMode: 'drop_mid_stream',
            chunks: ['partial'],
            dropAfterChunks: 1,
          },
        ],
      }),
      mcpGateway,
      artifactStore,
    });

    await expect(
      harness1.executeStep({
        companyId: state.companyId,
        actorPrincipalId: actorId,
        stepId: state.stepId,
        claimIdempotencyKey: claimKey,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Monotonic sequence replay.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toThrow(/dropped/i);

    // Run 2: replays the exact same claimIdempotencyKey (same runId & fencingEpoch!),
    // executes iter 1 (slot #3, call_tool -> checkpoint #3), then iter 2 (heartbeat #2, slot #4 -> complete).
    const harness2 = new AgentHarness({
      kernel: replayKernel,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'call_tool',
                toolName: 'text.dedupe_lines',
                args: { text: 'b\nb\n' },
              }),
            ],
          },
          {
            chunks: [
              JSON.stringify({
                type: 'complete',
                outputText: 'recovered cleanly',
                summary: 'Done without idempotency collision.',
              }),
            ],
          },
        ],
      }),
      mcpGateway,
      artifactStore,
    });

    const resumed = await harness2.executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      claimIdempotencyKey: claimKey,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Monotonic sequence replay.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resumed.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(checkpointKeys.map((k) => k.split(':').at(-1))).toEqual(['1', '2', '3']);
    expect(slotKeys.map((k) => k.split(':').at(-1))).toEqual(['1', '2', '3', '4']);
    expect(heartbeatKeys.map((k) => k.split(':').at(-1))).toEqual(['1', '2']);
  });

  it('strips stepInput.toolName on flat T0 step inputs so ManagedMcpGateway .strict() schema validation succeeds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-flat-t0-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({
      executionTier: 'T0',
      capabilityRef: null,
      stepInput: {
        toolName: 'text.dedupe_lines',
        text: 'a\nb\na\n',
      },
    });

    const modelGateway = new MockModelProvider();
    const mcpGateway = new ManagedMcpGateway();
    const artifactStore = new LocalArtifactStore(dir);
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway,
      artifactStore,
    });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Dedupe flat input.',
      taskContract: 'Run flat T0 input.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(0n),
    });

    expect(result.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(modelGateway.getCalls()).toHaveLength(0);
    if (result.status === 'SUBMITTED_FOR_VERIFICATION') {
      const verifiedBytes = await artifactStore.readVerified(result.storageRef, result.contentHash);
      expect(JSON.parse(Buffer.from(verifiedBytes).toString('utf8'))).toEqual({
        text: 'a\nb\n',
        removedCount: 1,
      });
    }
  });

  it('enforces paramsHash verification on crash-resumed prepare_action and throws IDEMPOTENCY_CONFLICT when params or targetRef mutate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-action-hash-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const actorId = principalId(randomUUID());
    const initialAction = {
      type: 'prepare_action',
      capabilityRef: 'webhook.dispatch',
      businessKey: 'bk-hash-check-1',
      targetRef: 'https://hooks.example.invalid/notify',
      params: { status: 'ready', amount: 10 },
      requiresApproval: false,
    };

    // Worker 1 prepares action, checkpoints paramsHash, then crashes mid-stream on iter 2.
    await expect(
      new AgentHarness({
        kernel,
        modelGateway: new MockModelProvider({
          scriptedResponses: [
            { chunks: [JSON.stringify(initialAction)], costMicroUsd: nonNegativeMicroUsd(50n) },
            { faultMode: 'drop_mid_stream', chunks: ['partial'], dropAfterChunks: 1 },
          ],
        }),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        unattendedActionCapabilities: ['webhook.dispatch'],
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: actorId,
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Prepare once.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toThrow(/dropped/i);
    expect(state.preparedActions).toHaveLength(1);

    // Worker 2 resumes and re-emits the same (capabilityRef, businessKey) with MUTATED params -> MUST fail IDEMPOTENCY_CONFLICT!
    let mutatedParamsErr: unknown;
    try {
      await new AgentHarness({
        kernel,
        modelGateway: new MockModelProvider({
          scriptedResponses: [
            {
              chunks: [
                JSON.stringify({
                  ...initialAction,
                  params: { status: 'ready', amount: 999 },
                }),
              ],
            },
          ],
        }),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: actorId,
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Prepare once.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });
    } catch (err: unknown) {
      mutatedParamsErr = err;
    }
    expect(mutatedParamsErr).toBeInstanceOf(OpcError);
    expect((mutatedParamsErr as OpcError).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(state.preparedActions).toHaveLength(1);

    // Worker 3 resumes with MUTATED targetRef -> MUST also fail IDEMPOTENCY_CONFLICT!
    let mutatedTargetErr: unknown;
    try {
      await new AgentHarness({
        kernel,
        modelGateway: new MockModelProvider({
          scriptedResponses: [
            {
              chunks: [
                JSON.stringify({
                  ...initialAction,
                  targetRef: 'https://hooks.example.invalid/different-endpoint',
                }),
              ],
            },
          ],
        }),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: actorId,
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Prepare once.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });
    } catch (err: unknown) {
      mutatedTargetErr = err;
    }
    expect(mutatedTargetErr).toBeInstanceOf(OpcError);
    expect((mutatedTargetErr as OpcError).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(state.preparedActions).toHaveLength(1);

    // Worker 4 resumes with IDENTICAL params & targetRef (different key order) -> skips cleanly and completes!
    const resumedOk = await new AgentHarness({
      kernel,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'prepare_action',
                capabilityRef: 'webhook.dispatch',
                businessKey: 'bk-hash-check-1',
                targetRef: 'https://hooks.example.invalid/notify',
                params: { amount: 10, status: 'ready' },
                requiresApproval: false,
              }),
            ],
          },
          {
            chunks: [
              JSON.stringify({
                type: 'complete',
                outputText: 'done after identical resume',
                summary: 'Done.',
              }),
            ],
          },
        ],
      }),
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    }).executeStep({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Prepare once.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });
    expect(resumedOk.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.preparedActions).toHaveLength(1);
  });

  it('fails closed with BUDGET_EXCEEDED on zero-budget T1–T5 steps before invoking ModelGateway', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-zero-budget-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const zeroCostT2Profiles: readonly ExecutionProfileCandidate[] = [
      {
        profileId: 't2-zero-cost-profile',
        supportedTiers: ['T1', 'T2'],
        modelId: 'mock-zero-cost-model',
        providerId: 'mock',
        dataRegions: ['us-east-1'],
        capabilities: ['streaming', 'json_mode'],
        maxSensitivity: 'internal',
        qualityScore: 90,
        expectedLatencyMs: 50,
        expectedModelCostMicroUsd: microUsd(0n),
      },
    ];

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'complete',
              outputText: 'must never run on 0n budget',
              summary: 'Should not execute.',
            }),
          ],
        },
      ],
    });
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    });

    let caught: unknown;
    try {
      await harness.executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Zero budget T2.',
        profileCandidates: zeroCostT2Profiles,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(0n),
      });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('BUDGET_EXCEEDED');
    expect(modelGateway.getCalls()).toHaveLength(0);
    expect(state.slotRequests).toHaveLength(0);
    expect(state.checkpoints.length).toBeGreaterThanOrEqual(1);
  });

  it('checkpoints and returns ABORTED cleanly when AbortError is thrown mid-tool call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-mid-tool-abort-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const controller = new AbortController();

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'call_tool',
              toolName: 'text.dedupe_lines',
              args: { text: 'a\na\n' },
            }),
          ],
          costMicroUsd: nonNegativeMicroUsd(42n),
        },
      ],
    });
    const abortingMcp = {
      listTools: async () => [],
      callTool: async () => {
        controller.abort('operator_cancelled');
        const abortErr = new Error('Tool execution aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      },
    };
    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway: abortingMcp,
      artifactStore: new LocalArtifactStore(dir),
    });

    const result = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Mid-tool abort.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      signal: controller.signal,
    });

    expect(result.status).toBe('ABORTED');
    expect(result.modelCalls).toBe(1);
    expect(result.totalModelCostMicroUsd).toBe(42n);
    expect(state.checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(state.submittedResults).toHaveLength(0);
  });
});
