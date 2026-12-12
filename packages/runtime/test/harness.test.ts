import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RequestTicketState } from '@opc/domain';
import {
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  MockMcpServer,
  MockModelProvider,
  type McpToolCallRequest,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
} from '@opc/gateway';
import {
  OpcError,
  actionId,
  approvalId,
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
  type ActionId,
  type ApprovalId,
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
  LoopDetector,
  type ExecutionProfileCandidate,
  type ExternalActionAdapterPort,
  type HarnessMcpGatewayPort,
  type KernelActionIntentView,
  type KernelCancelQueuedTicketInput,
  type KernelCancelQueuedTicketResult,
  type KernelClaimStepInput,
  type KernelClaimStepResult,
  type KernelCommitActionInput,
  type KernelCommitActionResult,
  type KernelGetActionIntentInput,
  type KernelHeartbeatInput,
  type KernelHeartbeatResult,
  type KernelLoadCheckpointInput,
  type KernelMarkAttemptHandoffInput,
  type KernelMarkAttemptHandoffResult,
  type KernelMarkTicketHandoffInput,
  type KernelPrepareActionInput,
  type KernelPrepareActionResult,
  type KernelRecordAttemptOutcomeInput,
  type KernelRecordAttemptOutcomeResult,
  type KernelRecordHandedOffAttemptUnknownInput,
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
  readonly ticketCancellations: KernelCancelQueuedTicketInput[];
  readonly ticketStates: Map<TicketId, RequestTicketState>;
  readonly heartbeats: KernelHeartbeatInput[];
  readonly maxRequests: number | null;
  fencingEpoch: number;
  leaseActive: boolean;
  currentLeaseId: LeaseId | null;
  currentRunId: RunId | null;
  nextSlotState: 'RESERVED' | 'QUEUED';
  promoteTicket(tid: TicketId): void;
  expireTicket(tid: TicketId): void;
}

function createInMemoryKernel(
  overrides: Partial<
    Pick<
      InMemoryKernelState,
      'executionTier' | 'capabilityRef' | 'stepInput' | 'nextSlotState' | 'maxRequests'
    >
  > = {},
): { readonly kernel: RuntimeKernelPort; readonly state: InMemoryKernelState } {
  const cid = companyId(randomUUID());
  const tid = taskId(randomUUID());
  const sid = stepId(randomUUID());
  const ticketStates = new Map<TicketId, RequestTicketState>();
  const queuedOrder: TicketId[] = [];

  const countOccupiedSlots = (): number => {
    let occupied = 0;
    for (const ticketState of ticketStates.values()) {
      if (
        ticketState === 'RESERVED' ||
        ticketState === 'HANDOFF_MARKED' ||
        ticketState === 'UNKNOWN'
      ) {
        occupied += 1;
      }
    }
    return occupied;
  };

  const promoteEligibleQueuedTickets = (): void => {
    if (state.maxRequests === null) {
      return;
    }
    while (countOccupiedSlots() < state.maxRequests && queuedOrder.length > 0) {
      const nextTid = queuedOrder.shift()!;
      if (ticketStates.get(nextTid) === 'QUEUED') {
        ticketStates.set(nextTid, 'RESERVED');
      }
    }
  };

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
    ticketCancellations: [],
    ticketStates,
    heartbeats: [],
    maxRequests: overrides.maxRequests ?? null,
    fencingEpoch: 0,
    leaseActive: false,
    currentLeaseId: null,
    currentRunId: null,
    nextSlotState: overrides.nextSlotState ?? 'RESERVED',
    promoteTicket(targetTicketId: TicketId): void {
      const current = ticketStates.get(targetTicketId);
      if (current !== 'QUEUED') {
        throw new Error(`Expected QUEUED ticket for promoteTicket, got ${String(current)}`);
      }
      ticketStates.set(targetTicketId, 'RESERVED');
      const idx = queuedOrder.indexOf(targetTicketId);
      if (idx >= 0) {
        queuedOrder.splice(idx, 1);
      }
    },
    expireTicket(targetTicketId: TicketId): void {
      const current = ticketStates.get(targetTicketId);
      if (current !== 'QUEUED' && current !== 'RESERVED') {
        throw new Error(`Expected QUEUED or RESERVED ticket for expireTicket, got ${String(current)}`);
      }
      ticketStates.set(targetTicketId, 'EXPIRED');
      const idx = queuedOrder.indexOf(targetTicketId);
      if (idx >= 0) {
        queuedOrder.splice(idx, 1);
      }
      promoteEligibleQueuedTickets();
    },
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
      const shouldQueue =
        (state.maxRequests !== null && countOccupiedSlots() >= state.maxRequests) ||
        state.nextSlotState === 'QUEUED';
      if (shouldQueue) {
        ticketStates.set(tid, 'QUEUED');
        queuedOrder.push(tid);
        return {
          ticketId: tid,
          state: 'QUEUED',
          queueSeq: String(ticketSeq),
          expiresAtIso: later,
          admittedAtIso: null,
          dispatchExpiresAtIso: null,
        };
      }
      ticketStates.set(tid, 'RESERVED');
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
      const currentState = ticketStates.get(input.ticketId);
      if (currentState === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
      }
      if (currentState !== 'RESERVED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot mark handoff on ticket in state ${currentState}`,
          { ticketId: input.ticketId, state: currentState },
        );
      }
      state.handoffs.push(input);
      ticketStates.set(input.ticketId, 'HANDOFF_MARKED');
      return {
        ticketId: input.ticketId,
        state: 'HANDOFF_MARKED',
      };
    },

    async releaseOrObserveTicket(
      input: KernelReleaseOrObserveTicketInput,
    ): Promise<KernelReleaseOrObserveTicketResult> {
      const currentState = ticketStates.get(input.ticketId);
      if (currentState === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
      }
      if (input.outcome === 'UNKNOWN') {
        if (currentState !== 'HANDOFF_MARKED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Cannot mark ticket in state ${currentState} as UNKNOWN`,
            { ticketId: input.ticketId, state: currentState },
          );
        }
        state.ticketReleases.push(input);
        ticketStates.set(input.ticketId, 'UNKNOWN');
        return {
          ticketId: input.ticketId,
          state: 'UNKNOWN',
        };
      }
      if (input.evidenceRef === undefined || input.evidenceRef === null || input.evidenceRef.trim().length === 0) {
        throw new OpcError('VALIDATION_ERROR', 'evidenceRef must be a non-empty string');
      }
      if (currentState !== 'HANDOFF_MARKED' && currentState !== 'UNKNOWN') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot release ticket in state ${currentState}; expected HANDOFF_MARKED or UNKNOWN`,
          { ticketId: input.ticketId, state: currentState },
        );
      }
      state.ticketReleases.push(input);
      ticketStates.set(input.ticketId, 'RELEASED');
      promoteEligibleQueuedTickets();
      return {
        ticketId: input.ticketId,
        state: 'RELEASED',
      };
    },

    async cancelQueuedTicket(
      input: KernelCancelQueuedTicketInput,
    ): Promise<KernelCancelQueuedTicketResult> {
      const currentState = ticketStates.get(input.ticketId);
      if (currentState === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
      }
      if (currentState !== 'QUEUED' && currentState !== 'RESERVED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot cancel ticket in state ${currentState}`,
          { ticketId: input.ticketId, state: currentState },
        );
      }
      state.ticketCancellations.push(input);
      ticketStates.set(input.ticketId, 'CANCELLED');
      const idx = queuedOrder.indexOf(input.ticketId);
      if (idx >= 0) {
        queuedOrder.splice(idx, 1);
      }
      if (currentState === 'RESERVED') {
        promoteEligibleQueuedTickets();
      }
      return {
        ticketId: input.ticketId,
        state: 'CANCELLED',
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
    if (parked.status === 'WAITING_QUOTA') {
      state.promoteTicket(parked.ticketId);
    }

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
      if (parked.status === 'WAITING_QUOTA') {
        state.promoteTicket(parked.ticketId);
      }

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
    if (parked.status === 'WAITING_QUOTA') {
      state.promoteTicket(parked.ticketId);
    }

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
      modelId: 'mock-zero-cost-model',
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

  it('rejects existing AUTHORIZED attempts lacking approvalId or with REVOKED/EXPIRED/PENDING approvals across all handoff paths (F-008)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-f008-'));
    tempDirs.push(dir);

    const buildSeededKernel = (opts: {
      readonly buildIntentView: (
        aid: ActionId,
        currentLeaseId: LeaseId,
      ) => KernelActionIntentView;
      readonly commitResult?: (
        aid: ActionId,
        currentLeaseId: LeaseId,
      ) => KernelCommitActionResult;
      readonly commitThrowsInvalidTransition?: boolean;
    }) => {
      const base = createInMemoryKernel({ executionTier: 'T2' });
      const aid = actionId(randomUUID());
      const apid = approvalId(randomUUID());
      const priorLeaseId = leaseId(randomUUID());
      const dispatchedCalls: string[] = [];

      base.state.checkpoints.push({
        checkpointId: randomUUID(),
        taskId: base.state.taskId,
        stepId: base.state.stepId,
        runId: runId(randomUUID()),
        leaseId: priorLeaseId,
        seqNo: '1',
        payload: {
          schemaVersion: 1,
          iteration: 1,
          workingState: { stepInput: base.state.stepInput },
          evidenceRefs: [],
          episodicHistory: [],
          completedActionKeys: {
            'webhook.dispatch:bk-f008': {
              actionIntentId: aid,
              approvalId: null,
              status: 'DISPATCH_INTENT',
              requiresApproval: false,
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
        artifactId: null,
        createdAt: new Date().toISOString(),
      });

      const kernel: RuntimeKernelPort = {
        ...base.kernel,
        async getActionIntent(_input: KernelGetActionIntentInput) {
          return opts.buildIntentView(aid, base.state.currentLeaseId!);
        },
        async commitAction(input: KernelCommitActionInput) {
          if (opts.commitThrowsInvalidTransition) {
            throw new OpcError('INVALID_STATE_TRANSITION', 'Existing authorized attempt exists');
          }
          if (opts.commitResult !== undefined) {
            return opts.commitResult(aid, input.leaseId);
          }
          return {
            actionIntentId: aid,
            dispatchAttemptId: randomUUID(),
            approvalStatus: null,
            intentStatus: 'DISPATCH_INTENT',
            replayed: false,
          };
        },
        async markAttemptHandoff(input: KernelMarkAttemptHandoffInput) {
          throw new Error(`markAttemptHandoff must not be reached: ${input.dispatchAttemptId}`);
        },
        async recordAttemptOutcome(input: KernelRecordAttemptOutcomeInput) {
          return {
            dispatchAttemptId: input.dispatchAttemptId,
            attemptStatus: input.outcome,
            intentStatus: 'SUCCEEDED',
            replayed: false,
          };
        },
      };

      const actionAdapter: ExternalActionAdapterPort = {
        async dispatch(req) {
          dispatchedCalls.push(req.dispatchAttemptId);
          return { providerAccount: 'mock', receiptKey: `rcpt:${req.dispatchAttemptId}` };
        },
      };

      return { kernel, state: base.state, aid, apid, actionAdapter, dispatchedCalls };
    };

    const runStep = async (
      kernel: RuntimeKernelPort,
      state: InMemoryKernelState,
      actionAdapter: ExternalActionAdapterPort,
      unattendedCapabilities: readonly string[] = [],
    ) => {
      const harness = new AgentHarness({
        kernel,
        modelGateway: new MockModelProvider({
          scriptedResponses: [
            {
              chunks: [
                JSON.stringify({ type: 'complete', outputText: 'done', summary: 'Done.' }),
              ],
            },
          ],
        }),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        actionAdapter,
        unattendedActionCapabilities: unattendedCapabilities,
      });
      return await harness.executeStep({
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
    };

    // 1. Top-level existingAuthorized with approvalId: null after policy tightened -> FORBIDDEN
    const case1 = buildSeededKernel({
      buildIntentView: (aid, currentLeaseId) => ({
        actionIntentId: aid,
        capabilityRef: 'webhook.dispatch',
        businessKey: 'bk-f008',
        params: {},
        status: 'DISPATCH_INTENT',
        requiresApproval: false,
        latestApprovalId: null,
        latestApprovalStatus: null,
        attempts: [{ dispatchAttemptId: 'att-no-approval', status: 'AUTHORIZED', leaseId: currentLeaseId, approvalId: null }],
      }),
    });
    await expect(runStep(case1.kernel, case1.state, case1.actionAdapter)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(case1.dispatchedCalls).toHaveLength(0);

    // 2. Top-level existingAuthorized with REVOKED / EXPIRED / PENDING approval -> FORBIDDEN
    for (const badStatus of ['REVOKED', 'EXPIRED', 'PENDING'] as const) {
      const badApprCase = buildSeededKernel({
        buildIntentView: (aid, currentLeaseId) => ({
          actionIntentId: aid,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-f008',
          params: {},
          status: 'DISPATCH_INTENT',
          requiresApproval: true,
          latestApprovalId: approvalId(randomUUID()),
          latestApprovalStatus: badStatus,
          attempts: [
            {
              dispatchAttemptId: `att-${badStatus}`,
              status: 'AUTHORIZED',
              leaseId: currentLeaseId,
              approvalId: approvalId(randomUUID()),
            },
          ],
        }),
      });
      await expect(
        runStep(badApprCase.kernel, badApprCase.state, badApprCase.actionAdapter),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(badApprCase.dispatchedCalls).toHaveLength(0);
    }

    // 3. commitAction INVALID_STATE_TRANSITION recheck with approvalId: null -> FORBIDDEN
    let recheckReads = 0;
    const case3 = buildSeededKernel({
      commitThrowsInvalidTransition: true,
      buildIntentView: (aid, currentLeaseId) => {
        recheckReads += 1;
        if (recheckReads === 1) {
          return {
            actionIntentId: aid,
            capabilityRef: 'webhook.dispatch',
            businessKey: 'bk-f008',
            params: {},
            status: 'AUTHORIZED',
            requiresApproval: true,
            latestApprovalId: approvalId(randomUUID()),
            latestApprovalStatus: 'ACTIVE',
            attempts: [],
          };
        }
        return {
          actionIntentId: aid,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-f008',
          params: {},
          status: 'DISPATCH_INTENT',
          requiresApproval: true,
          latestApprovalId: null,
          latestApprovalStatus: 'ACTIVE',
          attempts: [{ dispatchAttemptId: 'att-recheck', status: 'AUTHORIZED', leaseId: currentLeaseId }],
        };
      },
    });
    await expect(runStep(case3.kernel, case3.state, case3.actionAdapter)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(case3.dispatchedCalls).toHaveLength(0);

    // 4. commitRes.replayed AUTHORIZED recheck with REVOKED approval -> FORBIDDEN
    let replayReads = 0;
    const replayedAttemptId = randomUUID();
    const replayedApprId = approvalId(randomUUID());
    const case4 = buildSeededKernel({
      commitResult: (aid) => ({
        actionIntentId: aid,
        dispatchAttemptId: replayedAttemptId,
        approvalStatus: 'ACTIVE',
        intentStatus: 'DISPATCH_INTENT',
        replayed: true,
      }),
      buildIntentView: (aid, currentLeaseId) => {
        replayReads += 1;
        return {
          actionIntentId: aid,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-f008',
          params: {},
          status: 'DISPATCH_INTENT',
          requiresApproval: true,
          latestApprovalId: replayedApprId,
          latestApprovalStatus: replayReads === 1 ? 'ACTIVE' : 'REVOKED',
          attempts:
            replayReads === 1
              ? []
              : [
                  {
                    dispatchAttemptId: replayedAttemptId,
                    status: 'AUTHORIZED',
                    leaseId: currentLeaseId,
                    approvalId: replayedApprId,
                  },
                ],
        };
      },
    });
    await expect(runStep(case4.kernel, case4.state, case4.actionAdapter)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(case4.dispatchedCalls).toHaveLength(0);

    // 5. Positive control: existing AUTHORIZED attempt with EXHAUSTED approval + valid approvalId IS allowed to hand off
    const exhaustedApprId = approvalId(randomUUID());
    const exhaustedAttemptId = randomUUID();
    const base5 = createInMemoryKernel({ executionTier: 'T2' });
    const aid5 = actionId(randomUUID());
    const dispatched5: string[] = [];
    base5.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: base5.state.taskId,
      stepId: base5.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: base5.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'webhook.dispatch:bk-f008-ok': {
            actionIntentId: aid5,
            approvalId: exhaustedApprId,
            status: 'DISPATCH_INTENT',
            requiresApproval: true,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });
    const kernel5: RuntimeKernelPort = {
      ...base5.kernel,
      async getActionIntent() {
        return {
          actionIntentId: aid5,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-f008-ok',
          params: {},
          status: 'DISPATCH_INTENT',
          requiresApproval: true,
          latestApprovalId: exhaustedApprId,
          latestApprovalStatus: 'EXHAUSTED',
          attempts: [
            {
              dispatchAttemptId: exhaustedAttemptId,
              status: 'AUTHORIZED',
              leaseId: base5.state.currentLeaseId!,
              approvalId: exhaustedApprId,
            },
          ],
        };
      },
      async commitAction() {
        throw new Error('commitAction should not be called when existingAuthorized exists');
      },
      async markAttemptHandoff(input: KernelMarkAttemptHandoffInput) {
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'HANDOFF_MARKED',
          intentStatus: 'DISPATCHED',
          replayed: false,
        };
      },
      async recordAttemptOutcome(input: KernelRecordAttemptOutcomeInput) {
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'EFFECT_CONFIRMED',
          intentStatus: 'SUCCEEDED',
          replayed: false,
        };
      },
    };
    const res5 = await runStep(kernel5, base5.state, {
      async dispatch(req) {
        dispatched5.push(req.dispatchAttemptId);
        return { providerAccount: 'mock', receiptKey: `rcpt:${req.dispatchAttemptId}` };
      },
    });
    expect(res5.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(dispatched5).toEqual([exhaustedAttemptId]);
  });

  it('persists durable UNKNOWN via recordHandedOffAttemptUnknown on lease loss during dispatch and on HANDOFF_MARKED restart recovery (F-009)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-f009-'));
    tempDirs.push(dir);

    // Part A: lease expires during slow outbound dispatch -> recordAttemptOutcome throws FENCING_EPOCH_STALE -> fallback recordHandedOffAttemptUnknown
    const baseA = createInMemoryKernel({ executionTier: 'T2' });
    const aidA = actionId(randomUUID());
    const attemptIdA = randomUUID();
    const unknownFallbackCallsA: KernelRecordHandedOffAttemptUnknownInput[] = [];

    baseA.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: baseA.state.taskId,
      stepId: baseA.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: baseA.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'webhook.dispatch:bk-f009-a': {
            actionIntentId: aidA,
            approvalId: null,
            status: 'PREPARED',
            requiresApproval: false,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });

    let leaseExpired = false;
    const kernelA: RuntimeKernelPort = {
      ...baseA.kernel,
      async saveCheckpoint(input: KernelSaveCheckpointInput) {
        if (leaseExpired) {
          throw new OpcError('FENCING_EPOCH_STALE', 'Lease expired');
        }
        return await baseA.kernel.saveCheckpoint(input);
      },
      async getActionIntent() {
        return {
          actionIntentId: aidA,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-f009-a',
          params: { msg: 'hello' },
          status: 'PREPARED',
          requiresApproval: false,
          latestApprovalId: null,
          latestApprovalStatus: null,
          attempts: [],
        };
      },
      async commitAction(): Promise<KernelCommitActionResult> {
        return {
          actionIntentId: aidA,
          dispatchAttemptId: attemptIdA,
          approvalStatus: null,
          intentStatus: 'DISPATCH_INTENT',
          replayed: false,
        };
      },
      async markAttemptHandoff(input: KernelMarkAttemptHandoffInput): Promise<KernelMarkAttemptHandoffResult> {
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'HANDOFF_MARKED',
          intentStatus: 'DISPATCHED',
          replayed: false,
        };
      },
      async recordAttemptOutcome(): Promise<KernelRecordAttemptOutcomeResult> {
        throw new OpcError('FENCING_EPOCH_STALE', 'Lease expired while waiting on external provider');
      },
      async recordHandedOffAttemptUnknown(
        input: KernelRecordHandedOffAttemptUnknownInput,
      ): Promise<KernelRecordAttemptOutcomeResult> {
        unknownFallbackCallsA.push(input);
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'UNKNOWN',
          intentStatus: 'UNKNOWN',
          replayed: false,
        };
      },
    };

    const failingAdapter: ExternalActionAdapterPort = {
      async dispatch() {
        leaseExpired = true;
        throw new Error('Provider gateway socket reset');
      },
    };

    await expect(
      new AgentHarness({
        kernel: kernelA,
        modelGateway: new MockModelProvider(),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        actionAdapter: failingAdapter,
        unattendedActionCapabilities: ['webhook.dispatch'],
      }).executeStep({
        companyId: baseA.state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: baseA.state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toThrow('Provider gateway socket reset');

    expect(unknownFallbackCallsA).toHaveLength(1);
    expect(unknownFallbackCallsA[0]).toMatchObject({
      dispatchAttemptId: attemptIdA,
      idempotencyKey: `action-unknown-post-lease:${aidA}:${attemptIdA}`,
      errorDetail: 'Provider gateway socket reset',
    });

    // Part B: restart recovery sees unconfirmed HANDOFF_MARKED attempt -> persists UNKNOWN before throwing CONFLICT_CAS
    const baseB = createInMemoryKernel({ executionTier: 'T2' });
    const aidB = actionId(randomUUID());
    const attemptIdB = randomUUID();
    const unknownRestartCallsB: KernelRecordHandedOffAttemptUnknownInput[] = [];

    baseB.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: baseB.state.taskId,
      stepId: baseB.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: baseB.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'webhook.dispatch:bk-f009-b': {
            actionIntentId: aidB,
            approvalId: null,
            status: 'DISPATCHED',
            requiresApproval: false,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });

    const kernelB: RuntimeKernelPort = {
      ...baseB.kernel,
      async getActionIntent() {
        return {
          actionIntentId: aidB,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-f009-b',
          params: {},
          status: 'DISPATCHED',
          requiresApproval: false,
          latestApprovalId: null,
          latestApprovalStatus: null,
          attempts: [{ dispatchAttemptId: attemptIdB, status: 'HANDOFF_MARKED' }],
        };
      },
      async recordHandedOffAttemptUnknown(
        input: KernelRecordHandedOffAttemptUnknownInput,
      ): Promise<KernelRecordAttemptOutcomeResult> {
        unknownRestartCallsB.push(input);
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'UNKNOWN',
          intentStatus: 'UNKNOWN',
          replayed: false,
        };
      },
    };

    await expect(
      new AgentHarness({
        kernel: kernelB,
        modelGateway: new MockModelProvider(),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        unattendedActionCapabilities: ['webhook.dispatch'],
      }).executeStep({
        companyId: baseB.state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: baseB.state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT_CAS' });

    expect(unknownRestartCallsB).toHaveLength(1);
    expect(unknownRestartCallsB[0]).toMatchObject({
      dispatchAttemptId: attemptIdB,
      idempotencyKey: `action-unknown-restart:${aidB}:${attemptIdB}`,
    });
    const savedActions = baseB.state.checkpoints.at(-1)?.payload['completedActionKeys'] as Record<
      string,
      { status: string }
    >;
    expect(savedActions['webhook.dispatch:bk-f009-b']?.status).toBe('UNKNOWN');
  });

  it('re-establishes WAITING_APPROVAL on recovered PENDING intents even without actionAdapter and guards complete against unresolved actions (F-011)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-f011-'));
    tempDirs.push(dir);

    // Part A: crash after prepareAction + checkpoint, before registerWait -> recovery re-establishes WAITING_APPROVAL without calling ModelGateway
    const baseA = createInMemoryKernel({ executionTier: 'T2' });
    const aidA = actionId(randomUUID());
    const apidA = approvalId(randomUUID());

    baseA.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: baseA.state.taskId,
      stepId: baseA.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: baseA.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'email.send:bk-f011-pending': {
            actionIntentId: aidA,
            approvalId: apidA,
            status: 'PREPARED',
            requiresApproval: true,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });

    const kernelA: RuntimeKernelPort = {
      ...baseA.kernel,
      async getActionIntent() {
        return {
          actionIntentId: aidA,
          capabilityRef: 'email.send',
          businessKey: 'bk-f011-pending',
          params: {},
          status: 'PREPARED',
          requiresApproval: true,
          latestApprovalId: apidA,
          latestApprovalStatus: 'PENDING',
          attempts: [],
        };
      },
    };
    const modelGatewayA = new MockModelProvider({
      scriptedResponses: [
        { chunks: [JSON.stringify({ type: 'complete', outputText: 'premature', summary: 'No' })] },
      ],
    });

    const resA = await new AgentHarness({
      kernel: kernelA,
      modelGateway: modelGatewayA,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
      // Deliberately omit actionAdapter and blockUnconfiguredOutboundDispatch to test recovery without adapter
    }).executeStep({
      companyId: baseA.state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: baseA.state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resA.status).toBe('WAITING_APPROVAL');
    if (resA.status === 'WAITING_APPROVAL') {
      expect(resA.actionIntentId).toBe(aidA);
      expect(resA.approvalId).toBe(apidA);
    }
    expect(modelGatewayA.getCalls()).toHaveLength(0);
    expect(baseA.state.waitRegistrations).toHaveLength(1);
    expect(baseA.state.waitRegistrations[0]?.matchEventType).toBe('action.approved');
    expect(baseA.state.waitRegistrations[0]?.matchCorrelationKey).toBe(aidA);
    expect(baseA.state.submittedResults).toHaveLength(0);

    // Part B: in #handleCompleteDecision, if getActionIntent shows an unresolved action (e.g. AUTHORIZED without adapter), refuse completion with CONFLICT_CAS
    const baseB = createInMemoryKernel({ executionTier: 'T2' });
    const aidB = actionId(randomUUID());
    const apidB = approvalId(randomUUID());
    baseB.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: baseB.state.taskId,
      stepId: baseB.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: baseB.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'email.send:bk-f011-complete-guard': {
            actionIntentId: aidB,
            approvalId: apidB,
            status: 'AUTHORIZED',
            requiresApproval: true,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });
    const kernelB: RuntimeKernelPort = {
      ...baseB.kernel,
      async getActionIntent() {
        return {
          actionIntentId: aidB,
          capabilityRef: 'email.send',
          businessKey: 'bk-f011-complete-guard',
          params: {},
          status: 'AUTHORIZED',
          requiresApproval: true,
          latestApprovalId: apidB,
          latestApprovalStatus: 'ACTIVE',
          attempts: [],
        };
      },
    };
    await expect(
      new AgentHarness({
        kernel: kernelB,
        modelGateway: new MockModelProvider({
          scriptedResponses: [
            { chunks: [JSON.stringify({ type: 'complete', outputText: 'premature', summary: 'No' })] },
          ],
        }),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep({
        companyId: baseB.state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: baseB.state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT_CAS' });
    expect(baseB.state.submittedResults).toHaveLength(0);

    // Part C: effectiveRequiresApproval && apprStatus === null && PREPARED with wokenImmediately: true -> still returns WAITING_APPROVAL without model call
    const baseC = createInMemoryKernel({ executionTier: 'T2' });
    const aidC = actionId(randomUUID());
    baseC.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: baseC.state.taskId,
      stepId: baseC.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: baseC.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'email.send:bk-f011-null-prepared': {
            actionIntentId: aidC,
            approvalId: null,
            status: 'PREPARED',
            requiresApproval: true,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });
    const kernelC: RuntimeKernelPort = {
      ...baseC.kernel,
      async registerWait(input: KernelRegisterWaitInput): Promise<KernelRegisterWaitResult> {
        const res = await baseC.kernel.registerWait(input);
        return {
          ...res,
          waitState: 'CONSUMED',
          stepStatus: 'READY_TO_RESUME',
          runStatus: 'CHECKPOINTED',
          wokenImmediately: true,
          matchedEventId: randomUUID(),
        };
      },
      async getActionIntent() {
        return {
          actionIntentId: aidC,
          capabilityRef: 'email.send',
          businessKey: 'bk-f011-null-prepared',
          params: {},
          status: 'PREPARED',
          requiresApproval: true,
          latestApprovalId: null,
          latestApprovalStatus: null,
          attempts: [],
        };
      },
    };
    const modelGatewayC = new MockModelProvider({
      scriptedResponses: [
        { chunks: [JSON.stringify({ type: 'complete', outputText: 'should not run', summary: 'No' })] },
      ],
    });
    const resC = await new AgentHarness({
      kernel: kernelC,
      modelGateway: modelGatewayC,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
      blockUnconfiguredOutboundDispatch: true,
    }).executeStep({
      companyId: baseC.state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: baseC.state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });
    expect(resC.status).toBe('WAITING_APPROVAL');
    expect(modelGatewayC.getCalls()).toHaveLength(0);
    expect(baseC.state.submittedResults).toHaveLength(0);
  });

  it('requires exact live modelId descriptor match and intersects json_mode/tool_calls capabilities (Batch 2 F-004)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-b2-f004-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });

    // 1. Describe-only gateway with mismatched modelId MUST exclude unverified candidate -> NO_FEASIBLE_PROFILE
    const mismatchedDescribeGateway = new MockModelProvider({
      modelId: 'actual-gateway-model',
      scriptedResponses: [
        { chunks: [JSON.stringify({ type: 'complete', outputText: 'nope', summary: 'Nope' })] },
      ],
    });
    const unverifiedProfiles: readonly ExecutionProfileCandidate[] = [
      {
        profileId: 'unverified-candidate',
        supportedTiers: ['T2'],
        modelId: 'claimed-but-missing-model',
        providerId: 'mock-provider',
        dataRegions: ['us-east-1'],
        capabilities: ['streaming', 'json_mode'],
        maxSensitivity: 'internal',
        qualityScore: 95,
        expectedLatencyMs: 50,
        expectedModelCostMicroUsd: nonNegativeMicroUsd(10n),
      },
    ];

    await expect(
      new AgentHarness({
        kernel,
        modelGateway: mismatchedDescribeGateway,
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: unverifiedProfiles,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(1_000n),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'NO_FEASIBLE_PROFILE' });
    expect(mismatchedDescribeGateway.getCalls()).toHaveLength(0);

    // 2. listModels() gateway intersects json_mode/tool_calls per exact modelId and selects verified fallback
    const liveCaps: readonly ModelCapabilities[] = [
      {
        providerId: 'mock',
        modelId: 'cheap-no-json',
        supportsStreaming: true,
        supportsToolCalls: false,
        supportsJsonMode: false,
        maxContextTokens: 64_000,
        maxOutputTokens: 4_096,
      },
      {
        providerId: 'mock',
        modelId: 'verified-json-model',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        maxContextTokens: 128_000,
        maxOutputTokens: 8_192,
      },
    ];
    const invokedModels: Array<string | undefined> = [];
    const multiModelGateway: ModelGatewayPort = {
      describe: () => liveCaps[0]!,
      listModels: () => liveCaps,
      async *invokeStream(req) {
        invokedModels.push(req.model);
        const text = JSON.stringify({
          type: 'complete',
          outputText: 'verified-model-output',
          summary: 'Verified.',
        });
        yield { type: 'chunk', delta: text, index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: text,
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            costMicroUsd: nonNegativeMicroUsd(50n),
          },
        };
      },
    };

    const multiCandidates: readonly ExecutionProfileCandidate[] = [
      {
        profileId: 'cheap-claiming-json',
        supportedTiers: ['T2'],
        modelId: 'cheap-no-json',
        providerId: 'mock',
        dataRegions: ['us-east-1'],
        capabilities: ['streaming', 'json_mode', 'tool_calls'],
        maxSensitivity: 'internal',
        qualityScore: 95,
        expectedLatencyMs: 50,
        expectedModelCostMicroUsd: nonNegativeMicroUsd(1n),
      },
      {
        profileId: 'unlisted-model',
        supportedTiers: ['T2'],
        modelId: 'ghost-model',
        providerId: 'mock',
        dataRegions: ['us-east-1'],
        capabilities: ['streaming', 'json_mode', 'tool_calls'],
        maxSensitivity: 'internal',
        qualityScore: 99,
        expectedLatencyMs: 10,
        expectedModelCostMicroUsd: nonNegativeMicroUsd(0n),
      },
      {
        profileId: 'verified-json-profile',
        supportedTiers: ['T2'],
        modelId: 'verified-json-model',
        providerId: 'mock',
        dataRegions: ['us-east-1'],
        capabilities: ['streaming', 'json_mode', 'tool_calls'],
        maxSensitivity: 'internal',
        qualityScore: 90,
        expectedLatencyMs: 100,
        expectedModelCostMicroUsd: nonNegativeMicroUsd(50n),
      },
    ];

    const multiRes = await new AgentHarness({
      kernel,
      modelGateway: multiModelGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    }).executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: multiCandidates,
      allowedDataRegions: ['us-east-1'],
      requiredCapabilities: ['streaming', 'json_mode', 'tool_calls'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(1_000n),
    });

    expect(multiRes.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(invokedModels).toEqual(['verified-json-model']);
  });

  it('renews step lease with periodic heartbeats during a long model stream so submitStepResult never fails with FENCING_EPOCH_STALE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-keepalive-'));
    tempDirs.push(dir);

    const { kernel: baseKernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    let leaseExpiresAtMs = 0;

    const expiringKernel: RuntimeKernelPort = {
      ...baseKernel,
      async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
        const res = await baseKernel.claimStep(input);
        const ttlMs = input.leaseTtlMs ?? 30_000;
        leaseExpiresAtMs = Date.now() + ttlMs;
        return {
          ...res,
          expiresAt: new Date(leaseExpiresAtMs).toISOString(),
        };
      },
      async heartbeat(input: KernelHeartbeatInput): Promise<KernelHeartbeatResult> {
        if (Date.now() >= leaseExpiresAtMs) {
          throw new OpcError(
            'FENCING_EPOCH_STALE',
            'Lease already expired before heartbeat arrived',
          );
        }
        const res = await baseKernel.heartbeat(input);
        const ttlMs = input.leaseTtlMs ?? 30_000;
        leaseExpiresAtMs = Date.now() + ttlMs;
        return {
          ...res,
          expiresAt: new Date(leaseExpiresAtMs).toISOString(),
        };
      },
      async submitStepResult(
        input: KernelSubmitStepResultInput,
      ): Promise<KernelSubmitStepResultOutput> {
        if (Date.now() >= leaseExpiresAtMs) {
          throw new OpcError(
            'FENCING_EPOCH_STALE',
            'Command SubmitStepOutcome requires an active, matching worker lease with current fencing epoch',
          );
        }
        return await baseKernel.submitStepResult(input);
      },
    };

    const slowGateway: ModelGatewayPort = {
      describe: () => ({
        providerId: 'mock-provider',
        modelId: 'mock-model-v1',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        maxContextTokens: 8_192,
        maxOutputTokens: 1_024,
      }),
      async *invokeStream() {
        // Stream lasts longer than the entire 3s lease TTL; keepalive must fire every 1s.
        await new Promise((resolve) => setTimeout(resolve, 3_400));
        const payload = JSON.stringify({
          type: 'complete',
          outputText: 'Long streaming response finished cleanly under lease keepalive.',
          summary: 'Completed after >TTL stream duration.',
        });
        yield { type: 'chunk', delta: payload, index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: payload,
          usage: {
            inputTokens: 400,
            outputTokens: 200,
            costMicroUsd: nonNegativeMicroUsd(120n),
          },
        };
      },
    };

    const result = await new AgentHarness({
      kernel: expiringKernel,
      modelGateway: slowGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    }).executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      leaseTtlMs: 3_000,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Complete long-running stream without lease expiry.',
      taskContract: 'Long stream test.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(result.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(state.heartbeats.every((hb) => hb.leaseTtlMs === 3_000)).toBe(true);
    const uniqueKeys = new Set(state.heartbeats.map((hb) => hb.idempotencyKey));
    expect(uniqueKeys.size).toBe(state.heartbeats.length);

    // Ensure keepalive timer is fully stopped after executeStep returns.
    const heartbeatsAfterFinish = state.heartbeats.length;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(state.heartbeats.length).toBe(heartbeatsAfterFinish);
  }, 15_000);

  it('drains in-flight lease keepalive heartbeat before issuing the next fenced kernel mutation (submitStepResult)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-keepalive-drain-'));
    tempDirs.push(dir);

    const { kernel: baseKernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    const timeline: string[] = [];

    let resolveHeartbeatStarted!: () => void;
    const heartbeatStarted = new Promise<void>((resolve) => {
      resolveHeartbeatStarted = resolve;
    });
    let resolveDeferredHeartbeat!: () => void;
    const deferredHeartbeat = new Promise<void>((resolve) => {
      resolveDeferredHeartbeat = resolve;
    });
    let resolveStreamCompleted!: () => void;
    const streamCompleted = new Promise<void>((resolve) => {
      resolveStreamCompleted = resolve;
    });

    const deferredKernel: RuntimeKernelPort = {
      ...baseKernel,
      async heartbeat(input: KernelHeartbeatInput): Promise<KernelHeartbeatResult> {
        timeline.push('heartbeat:start');
        resolveHeartbeatStarted();
        await deferredHeartbeat;
        timeline.push('heartbeat:resolved');
        return await baseKernel.heartbeat(input);
      },
      async releaseOrObserveTicket(input) {
        timeline.push('releaseOrObserveTicket:start');
        return await baseKernel.releaseOrObserveTicket(input);
      },
      async registerArtifact(input) {
        timeline.push('registerArtifact:start');
        return await baseKernel.registerArtifact(input);
      },
      async saveCheckpoint(input) {
        timeline.push('saveCheckpoint:start');
        return await baseKernel.saveCheckpoint(input);
      },
      async submitStepResult(
        input: KernelSubmitStepResultInput,
      ): Promise<KernelSubmitStepResultOutput> {
        timeline.push('submitStepResult:start');
        return await baseKernel.submitStepResult(input);
      },
    };

    const gateway: ModelGatewayPort = {
      describe: () => ({
        providerId: 'mock-provider',
        modelId: 'mock-model-v1',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        maxContextTokens: 8_192,
        maxOutputTokens: 1_024,
      }),
      async *invokeStream() {
        await heartbeatStarted;
        const payload = JSON.stringify({
          type: 'complete',
          outputText: 'Stream finished while keepalive heartbeat was still pending.',
          summary: 'Deferred heartbeat drain test.',
        });
        yield { type: 'chunk', delta: payload, index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: payload,
          usage: {
            inputTokens: 200,
            outputTokens: 100,
            costMicroUsd: nonNegativeMicroUsd(80n),
          },
        };
        timeline.push('stream:end');
        resolveStreamCompleted();
      },
    };

    const executePromise = new AgentHarness({
      kernel: deferredKernel,
      modelGateway: gateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    }).executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      leaseTtlMs: 3_000,
      constitutionPolicy: 'Follow policy.',
      goalAcceptance: 'Drain in-flight heartbeat before fenced kernel mutation.',
      taskContract: 'Deferred heartbeat drain contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    await heartbeatStarted;
    await streamCompleted;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // While the in-flight heartbeat is still pending, no subsequent fenced kernel mutation may start.
    expect(state.submittedResults.length).toBe(0);
    expect(state.checkpoints.length).toBe(0);
    expect(state.registeredArtifacts.length).toBe(0);
    expect(state.ticketReleases.length).toBe(0);
    expect(timeline).toEqual(['heartbeat:start', 'stream:end']);

    resolveDeferredHeartbeat();
    const result = await executePromise;

    expect(result.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.submittedResults.length).toBe(1);
    expect(state.heartbeats.length).toBe(1);
    const hbResolvedIdx = timeline.indexOf('heartbeat:resolved');
    const submitIdx = timeline.indexOf('submitStepResult:start');
    expect(hbResolvedIdx).toBeGreaterThan(-1);
    expect(submitIdx).toBeGreaterThan(hbResolvedIdx);
  }, 15_000);

  it('skips duplicate #withLeaseKeepalive heartbeats when mcpGateway.managesOwnLeaseKeepalive returns true, while keeping heartbeats active for false or undefined', async () => {
    const runModelToolCase = async (
      mode: 'true' | 'false' | 'undefined',
    ): Promise<number> => {
      const dir = await mkdtemp(join(tmpdir(), `opc-runtime-self-hb-${mode}-`));
      tempDirs.push(dir);
      const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });

      let modelTurn = 0;
      const modelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-provider',
          modelId: 'mock-model-v1',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 8_192,
          maxOutputTokens: 1_024,
        }),
        async *invokeStream() {
          modelTurn += 1;
          const payload =
            modelTurn === 1
              ? JSON.stringify({
                  type: 'call_tool',
                  toolName: 'slow.mcp.tool',
                  args: { input: 'hello' },
                })
              : JSON.stringify({
                  type: 'complete',
                  outputText: 'Completed after slow tool call.',
                  summary: 'Slow tool test done.',
                });
          yield { type: 'chunk', delta: payload, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: payload,
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              costMicroUsd: nonNegativeMicroUsd(40n),
            },
          };
        },
      };

      let heartbeatsBeforeTool = 0;
      let heartbeatsAtToolEnd = 0;
      const toolDescriptor: McpToolDescriptor = {
        name: 'slow.mcp.tool',
        description: 'Slow MCP test tool',
        riskTier: 'T0',
        idempotent: true,
        inputSchema: { type: 'object' },
      };

      const baseGateway: HarnessMcpGatewayPort = {
        listTools: async () => [toolDescriptor],
        callTool: async (req: McpToolCallRequest): Promise<McpToolCallResult> => {
          heartbeatsBeforeTool = state.heartbeats.length;
          await new Promise((resolve) => setTimeout(resolve, 1_300));
          heartbeatsAtToolEnd = state.heartbeats.length;
          return {
            callId: req.callId,
            toolName: req.toolName,
            isError: false,
            output: { ok: true },
            durationMs: 1_300,
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        },
      };

      const mcpGateway: HarnessMcpGatewayPort =
        mode === 'undefined'
          ? baseGateway
          : {
              ...baseGateway,
              managesOwnLeaseKeepalive: (toolName: string) =>
                mode === 'true' && toolName === 'slow.mcp.tool',
            };

      const res = await new AgentHarness({
        kernel,
        modelGateway,
        mcpGateway,
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        leaseTtlMs: 3_000,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Complete step cleanly.',
        taskContract: 'Keepalive deduplication test.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });

      expect(res.status).toBe('SUBMITTED_FOR_VERIFICATION');
      return heartbeatsAtToolEnd - heartbeatsBeforeTool;
    };

    const runT0ToolCase = async (selfManaged: boolean): Promise<number> => {
      const dir = await mkdtemp(join(tmpdir(), `opc-runtime-t0-hb-${String(selfManaged)}-`));
      tempDirs.push(dir);
      const { kernel, state } = createInMemoryKernel({
        executionTier: 'T0',
        capabilityRef: 'slow.t0.tool',
        stepInput: { value: 1 },
      });

      let heartbeatsBeforeTool = 0;
      let heartbeatsAtToolEnd = 0;
      const mcpGateway: HarnessMcpGatewayPort = {
        listTools: async () => [
          {
            name: 'slow.t0.tool',
            description: 'Slow T0 test tool',
            riskTier: 'T0',
            idempotent: true,
            inputSchema: { type: 'object' },
          },
        ],
        isDeterministicReadOnlyTool: (name: string) => name === 'slow.t0.tool',
        managesOwnLeaseKeepalive: (name: string) => selfManaged && name === 'slow.t0.tool',
        callTool: async (req: McpToolCallRequest): Promise<McpToolCallResult> => {
          heartbeatsBeforeTool = state.heartbeats.length;
          await new Promise((resolve) => setTimeout(resolve, 1_300));
          heartbeatsAtToolEnd = state.heartbeats.length;
          return {
            callId: req.callId,
            toolName: req.toolName,
            isError: false,
            output: { ok: true },
            durationMs: 1_300,
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        },
      };

      const t0Profiles: ExecutionProfileCandidate[] = [
        {
          profileId: 't0-local',
          supportedTiers: ['T0'],
          modelId: null,
          providerId: null,
          dataRegions: ['us-east-1'],
          capabilities: ['slow.t0.tool'],
          maxSensitivity: 'restricted',
          qualityScore: 100,
          expectedLatencyMs: 10,
          expectedModelCostMicroUsd: microUsd(0n),
        },
      ];

      const res = await new AgentHarness({
        kernel,
        modelGateway: new MockModelProvider(),
        mcpGateway,
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        leaseTtlMs: 3_000,
        constitutionPolicy: 'Follow policy.',
        goalAcceptance: 'Complete T0 step cleanly.',
        taskContract: 'T0 keepalive deduplication test.',
        profileCandidates: t0Profiles,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });

      expect(res.status).toBe('SUBMITTED_FOR_VERIFICATION');
      return heartbeatsAtToolEnd - heartbeatsBeforeTool;
    };

    const [trueCount, falseCount, undefinedCount, t0TrueCount, t0FalseCount] = await Promise.all([
      runModelToolCase('true'),
      runModelToolCase('false'),
      runModelToolCase('undefined'),
      runT0ToolCase(true),
      runT0ToolCase(false),
    ]);

    expect(trueCount).toBe(0);
    expect(falseCount).toBeGreaterThanOrEqual(1);
    expect(undefinedCount).toBeGreaterThanOrEqual(1);
    expect(t0TrueCount).toBe(0);
    expect(t0FalseCount).toBeGreaterThanOrEqual(1);
  }, 15_000);

  it('uses profileSelectionBudgetMicroUsd for profile selection while retaining remainingBudgetMicroUsd for cumulative loop accounting (F-001)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-f001-profile-budget-'));
    tempDirs.push(dir);

    // Case 1: Resumed step with 150_000n prior checkpoint spend, 2_000_000n fresh hold, 2_150_000n cumulative remainingBudget.
    // Expensive profile (2_100_000n) fits cumulative 2_150_000n but exceeds fresh 2_000_000n -> must pick cheap 150_000n fallback.
    const { kernel: k1, state: s1 } = createInMemoryKernel({ executionTier: 'T2' });
    s1.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: s1.taskId,
      stepId: s1.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      createdAt: new Date().toISOString(),
      artifactId: null,
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: {},
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {},
        loopDetectorState: new LoopDetector().exportState(),
        totalModelCostMicroUsd: '150000',
        totalToolCostMicroUsd: '0',
        modelCalls: 1,
        pendingQuotaTicketId: null,
        submittedArtifact: null,
        checkpointSeq: 1,
        slotSeq: 1,
        heartbeatSeq: 0,
      },
    });

    const invokedModels: Array<string | undefined> = [];
    const dualModelGateway: ModelGatewayPort = {
      describe: () => ({
        providerId: 'mock',
        modelId: 'cheap-fallback-model',
        supportsStreaming: true,
        supportsJsonMode: true,
        supportsToolCalls: true,
        maxContextTokens: 64_000,
        maxOutputTokens: 4_096,
      }),
      listModels: () => [
        {
          providerId: 'mock',
          modelId: 'cheap-fallback-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 64_000,
          maxOutputTokens: 4_096,
        },
        {
          providerId: 'mock',
          modelId: 'expensive-2100k-model',
          supportsStreaming: true,
          supportsJsonMode: true,
          supportsToolCalls: true,
          maxContextTokens: 64_000,
          maxOutputTokens: 4_096,
        },
      ],
      async *invokeStream(req) {
        invokedModels.push(req.model);
        const text = JSON.stringify({
          type: 'complete',
          outputText: 'completed-within-fresh-hold',
          summary: 'Completed.',
        });
        yield { type: 'chunk', delta: text, index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: text,
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            costMicroUsd: nonNegativeMicroUsd(100_000n),
          },
        };
      },
    };

    const dualCandidates: readonly ExecutionProfileCandidate[] = [
      {
        profileId: 'expensive-2100k-profile',
        supportedTiers: ['T2'],
        modelId: 'expensive-2100k-model',
        providerId: 'mock',
        dataRegions: ['us-east-1'],
        capabilities: ['streaming', 'json_mode', 'tool_calls'],
        maxSensitivity: 'internal',
        qualityScore: 99,
        expectedLatencyMs: 100,
        expectedModelCostMicroUsd: microUsd(2_100_000n),
      },
      {
        profileId: 'cheap-fallback-profile',
        supportedTiers: ['T2'],
        modelId: 'cheap-fallback-model',
        providerId: 'mock',
        dataRegions: ['us-east-1'],
        capabilities: ['streaming', 'json_mode', 'tool_calls'],
        maxSensitivity: 'internal',
        qualityScore: 85,
        expectedLatencyMs: 150,
        expectedModelCostMicroUsd: microUsd(150_000n),
      },
    ];

    const res1 = await new AgentHarness({
      kernel: k1,
      modelGateway: dualModelGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    }).executeStep({
      companyId: s1.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: s1.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: dualCandidates,
      allowedDataRegions: ['us-east-1'],
      requiredCapabilities: ['json_mode'],
      dataSensitivity: 'internal',
      minQualityScore: 70,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(2_150_000n),
      profileSelectionBudgetMicroUsd: nonNegativeMicroUsd(2_000_000n),
    });

    expect(res1.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(invokedModels).toEqual(['cheap-fallback-model']);
    expect(res1.totalModelCostMicroUsd).toBe(microUsd(250_000n));

    // Case 2: If only the 2_100_000n profile is passed, profileSelectionBudgetMicroUsd (2_000_000n) rejects with NO_FEASIBLE_PROFILE.
    const { kernel: k2, state: s2 } = createInMemoryKernel({ executionTier: 'T2' });
    await expect(
      new AgentHarness({
        kernel: k2,
        modelGateway: dualModelGateway,
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep({
        companyId: s2.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: s2.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: [dualCandidates[0]!],
        allowedDataRegions: ['us-east-1'],
        requiredCapabilities: ['json_mode'],
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(2_150_000n),
        profileSelectionBudgetMicroUsd: nonNegativeMicroUsd(2_000_000n),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'NO_FEASIBLE_PROFILE' });

    // Case 3: Prior checkpoint spend (1_900_000n) > profileSelectionBudgetMicroUsd (500_000n) still executes
    // because cumulative accounting uses remainingBudgetMicroUsd (2_400_000n).
    const { kernel: k3, state: s3 } = createInMemoryKernel({ executionTier: 'T2' });
    s3.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: s3.taskId,
      stepId: s3.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      createdAt: new Date().toISOString(),
      artifactId: null,
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: {},
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {},
        loopDetectorState: new LoopDetector().exportState(),
        totalModelCostMicroUsd: '1900000',
        totalToolCostMicroUsd: '0',
        modelCalls: 1,
        pendingQuotaTicketId: null,
        submittedArtifact: null,
        checkpointSeq: 1,
        slotSeq: 1,
        heartbeatSeq: 0,
      },
    });
    const res3 = await new AgentHarness({
      kernel: k3,
      modelGateway: dualModelGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    }).executeStep({
      companyId: s3.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: s3.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: [dualCandidates[1]!],
      allowedDataRegions: ['us-east-1'],
      requiredCapabilities: ['json_mode'],
      dataSensitivity: 'internal',
      minQualityScore: 70,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(2_400_000n),
      profileSelectionBudgetMicroUsd: nonNegativeMicroUsd(500_000n),
    });
    expect(res3.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(res3.totalModelCostMicroUsd).toBe(microUsd(2_000_000n));
  });

  it('keeps dynamic contextWorkingState (L5) and contextEvidenceRefs (L6) under tight token pressure without persisting them into checkpoints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-harness-l5l6-'));
    tempDirs.push(dir);
    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });

    const preSeededCheckpointPayload = {
      schemaVersion: 1 as const,
      iteration: 0,
      workingState: {
        stepInput: { prompt: 'process task' },
        sharedKey: 'checkpoint-wins',
      },
      evidenceRefs: ['checkpoint:ev:1'],
      episodicHistory: [
        {
          role: 'user' as const,
          content: `OLDEST_HISTORY_TURN_TO_DROP ${'x'.repeat(600)}`,
        },
        {
          role: 'assistant' as const,
          content: 'RECENT_HISTORY_TURN_KEEP',
        },
      ],
      completedActionKeys: {},
      loopDetectorState: new LoopDetector().exportState(),
      totalModelCostMicroUsd: '0',
      totalToolCostMicroUsd: '0',
      modelCalls: 0,
      pendingQuotaTicketId: null,
      submittedArtifact: null,
      checkpointSeq: 1,
      slotSeq: 0,
      heartbeatSeq: 0,
    };

    state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: state.taskId,
      stepId: state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      createdAt: new Date().toISOString(),
      artifactId: null,
      payload: structuredClone(preSeededCheckpointPayload),
    });

    const capturedBatches: Array<readonly { role: string; content: string }[]> = [];
    let callCount = 0;

    const modelGateway: ModelGatewayPort = {
      describe: (): ModelCapabilities => ({
        providerId: 'mock-provider',
        modelId: 'mock-model-v1',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        maxContextTokens: 4_096,
        maxOutputTokens: 512,
      }),
      async *invokeStream(req) {
        callCount += 1;
        capturedBatches.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
        const text =
          callCount === 1
            ? JSON.stringify({
                type: 'call_tool',
                toolName: 'text.dedupe_lines',
                args: { text: 'alpha\nbeta\nalpha\n' },
              })
            : JSON.stringify({
                type: 'complete',
                summary: 'Done after L5/L6 verification.',
                outputText: 'Final verified deliverable.',
              });
        yield { type: 'chunk', delta: text, index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: text,
          usage: {
            inputTokens: 80,
            outputTokens: 20,
            costMicroUsd: nonNegativeMicroUsd(10n),
          },
          usageReported: true,
        };
      },
    };

    const dynamicWorkingState = {
      sharedKey: 'dynamic-should-be-overridden',
      executorRoleAndBoundaries: '[EXECUTOR_ROLE_AND_BOUNDARIES]\nroleRef=analyst.strict',
      mcpToolCatalog: '[AVAILABLE_MCP_TOOLS]\n- text.dedupe_lines [T0]',
    };
    const dynamicEvidenceRefs = [
      '[INHERITED_PARENT_TASK_DELIVERABLES]\n- stepId=parent-step-1 | summary=PARENT_FACT_ALPHA',
      'checkpoint:ev:1',
    ];

    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
    });

    const res = await harness.executeStep({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      contextWorkingState: dynamicWorkingState,
      contextEvidenceRefs: dynamicEvidenceRefs,
      scratch: `EPHEMERAL_SCRATCH_TO_DROP ${'y'.repeat(600)}`,
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      requiredCapabilities: ['json_mode'],
      dataSensitivity: 'internal',
      minQualityScore: 70,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(100_000n),
      maxContextTokens: 320,
      outputReserveTokens: 100,
    });

    expect(res.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(capturedBatches.length).toBe(2);

    const firstTurnMessages = capturedBatches[0]!;
    const contractMessage = firstTurnMessages[1]!.content;
    const historyMessages = firstTurnMessages.slice(2);

    // Tight budget must drop L8 scratch and trim oldest L7 episodic history
    expect(contractMessage).not.toContain('[L8 SCRATCH]');
    expect(contractMessage).not.toContain('EPHEMERAL_SCRATCH_TO_DROP');
    expect(historyMessages.map((m) => m.content).join('\n')).not.toContain(
      'OLDEST_HISTORY_TURN_TO_DROP',
    );
    expect(historyMessages.map((m) => m.content).join('\n')).toContain('RECENT_HISTORY_TURN_KEEP');

    // L5 workingState and L6 evidenceRefs MUST survive intact
    const l5Start = contractMessage.indexOf('[L5 WORKING_STATE]');
    const l6Start = contractMessage.indexOf('[L6 EVIDENCE_REFS]');
    expect(l5Start).toBeGreaterThan(-1);
    expect(l6Start).toBeGreaterThan(l5Start);

    const l5Section = contractMessage.slice(l5Start, l6Start);
    const l6Section = contractMessage.slice(l6Start);

    expect(l5Section).toContain('[EXECUTOR_ROLE_AND_BOUNDARIES]');
    expect(l5Section).toContain('[AVAILABLE_MCP_TOOLS]');
    expect(l5Section).toContain('"sharedKey":"checkpoint-wins"');
    expect(l5Section).not.toContain('dynamic-should-be-overridden');

    expect(l6Section).toContain('[INHERITED_PARENT_TASK_DELIVERABLES]');
    expect(l6Section).toContain('PARENT_FACT_ALPHA');
    // Deduplicated across dynamic contextEvidenceRefs and checkpoint evidenceRefs
    expect(l6Section.indexOf('checkpoint:ev:1')).toBeGreaterThan(-1);
    expect(l6Section.indexOf('checkpoint:ev:1')).toBe(l6Section.lastIndexOf('checkpoint:ev:1'));

    // Persisted checkpoints MUST remain schema v1 and NEVER copy dynamic L5/L6 inputs into stored payloads
    const savedCheckpoints = state.checkpoints.slice(1);
    expect(savedCheckpoints.length).toBeGreaterThanOrEqual(1);
    for (const cp of savedCheckpoints) {
      expect(cp.payload['schemaVersion']).toBe(1);
      const storedWs = cp.payload['workingState'] as Record<string, unknown>;
      expect(storedWs['sharedKey']).toBe('checkpoint-wins');
      expect(storedWs).not.toHaveProperty('executorRoleAndBoundaries');
      expect(storedWs).not.toHaveProperty('mcpToolCatalog');

      const storedEv = cp.payload['evidenceRefs'] as readonly string[];
      expect(storedEv).toContain('checkpoint:ev:1');
      expect(storedEv.some((entry) => entry.includes('INHERITED_PARENT_TASK_DELIVERABLES'))).toBe(
        false,
      );
      expect(storedEv.some((entry) => entry.includes('PARENT_FACT_ALPHA'))).toBe(false);
    }
  });

  it('forwards reasoningEffort to invokeStream only when selected model advertises supportsReasoningEffort: true (F-008)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-harness-reasoning-'));
    tempDirs.push(dir);

    const runCase = async (
      supportsReasoningEffort: boolean | undefined,
      reasoningEffort: string | undefined,
    ): Promise<readonly ModelInvokeRequest[]> => {
      const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
      const captured: ModelInvokeRequest[] = [];
      const caps: ModelCapabilities = {
        providerId: 'mock-provider',
        modelId: 'mock-model-v1',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        ...(supportsReasoningEffort !== undefined ? { supportsReasoningEffort } : {}),
        maxContextTokens: 128_000,
        maxOutputTokens: 16_384,
      };
      const modelGateway: ModelGatewayPort = {
        describe: () => caps,
        listModels: () => [caps],
        async *invokeStream(req) {
          captured.push(req);
          const text = JSON.stringify({
            type: 'complete',
            outputText: 'done',
            summary: 'Completed reasoning effort test.',
          });
          yield { type: 'chunk', delta: text, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: text,
            usage: {
              inputTokens: 10,
              outputTokens: 5,
              costMicroUsd: nonNegativeMicroUsd(10n),
            },
            usageReported: true,
          };
        },
      };

      const harness = new AgentHarness({
        kernel,
        modelGateway,
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
      });

      const res = await harness.executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
        reasoningEffort,
      });
      expect(res.status).toBe('SUBMITTED_FOR_VERIFICATION');
      return captured;
    };

    // Advertises supportsReasoningEffort: true -> forwards trimmed value
    const supportedCalls = await runCase(true, '  high  ');
    expect(supportedCalls).toHaveLength(1);
    expect(supportedCalls[0]!.reasoningEffort).toBe('high');

    // Advertises supportsReasoningEffort: true, but reasoningEffort is "none" -> omitted
    const noneCalls = await runCase(true, 'none');
    expect(noneCalls).toHaveLength(1);
    expect('reasoningEffort' in noneCalls[0]!).toBe(false);

    // Advertises supportsReasoningEffort: false -> omitted
    const falseCalls = await runCase(false, 'high');
    expect(falseCalls).toHaveLength(1);
    expect('reasoningEffort' in falseCalls[0]!).toBe(false);

    // Omits supportsReasoningEffort (undefined) -> omitted
    const omittedCalls = await runCase(undefined, 'high');
    expect(omittedCalls).toHaveLength(1);
    expect('reasoningEffort' in omittedCalls[0]!).toBe(false);
  });

  it('invokes prepareModelRequest before quota admission and re-admits undersized promoted tickets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-harness-prepare-'));
    tempDirs.push(dir);
    const { kernel, state } = createInMemoryKernel({ nextSlotState: 'QUEUED' });
    const observedInvokeRequests: ModelInvokeRequest[] = [];
    let prepareCalls = 0;

    const caps: ModelCapabilities = {
      providerId: 'mock-provider',
      modelId: 'mock-model-v1',
      maxContextTokens: 16_384,
      maxOutputTokens: 2_048,
      supportsStreaming: true,
      supportsJsonMode: true,
      supportsToolCalls: true,
    };

    const modelGateway: ModelGatewayPort = {
      describe: () => caps,
      listModels: () => [caps],
      async *invokeStream(req) {
        observedInvokeRequests.push(req);
        const text = JSON.stringify({
          type: 'complete',
          summary: 'vision complete',
          outputText: 'ok',
        });
        yield { type: 'chunk', delta: text, index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: text,
          usage: {
            inputTokens: 1_400,
            outputTokens: 20,
            costMicroUsd: nonNegativeMicroUsd(50n),
          },
          usageReported: true,
        };
      },
    };

    const harness = new AgentHarness({
      kernel,
      modelGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
      prepareModelRequest: ({ messages }) => {
        prepareCalls += 1;
        const additionalInputTokens = prepareCalls === 1 ? 500 : 1_200;
        return {
          messages: [
            ...messages,
            {
              role: 'user',
              content: '[screenshot]',
              contentParts: [
                { type: 'text', text: 'Inspect captured screenshot' },
                {
                  type: 'image_url',
                  imageUrl: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'high' },
                },
              ],
            },
          ],
          additionalInputTokens,
        };
      },
    });

    const commonInput = {
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      reconcilerPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal' as const,
      minQualityScore: 70,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    };

    // First attempt: parks in QUEUED with first image token bound (+500)
    const first = await harness.executeStep(commonInput);
    expect(first.status).toBe('WAITING_QUOTA');
    expect(state.slotRequests).toHaveLength(1);
    const firstRequestedTokens = Number(state.slotRequests[0]!.requestedTokens);
    expect(firstRequestedTokens).toBeGreaterThan(500);
    if (first.status !== 'WAITING_QUOTA') {
      throw new Error('Expected WAITING_QUOTA');
    }

    // Resume after promotion: prepareModelRequest now requires +1200 (> promoted ticket's +500 bound)
    // Harness must cancel the undersized promoted RESERVED ticket via cancelQueuedTicket and re-admit!
    state.promoteTicket(first.ticketId);
    state.nextSlotState = 'RESERVED';
    const second = await harness.executeStep(commonInput);
    expect(second.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.slotRequests).toHaveLength(2);
    expect(Number(state.slotRequests[1]!.requestedTokens)).toBeGreaterThan(firstRequestedTokens);
    expect(state.ticketCancellations).toHaveLength(1);
    expect(state.ticketCancellations[0]?.ticketId).toBe(first.ticketId);
    expect(state.ticketCancellations[0]?.actorPrincipalId).toBe(commonInput.actorPrincipalId);
    expect(state.ticketCancellations[0]?.reason?.startsWith('model-rebound:')).toBe(true);
    expect(state.ticketStates.get(first.ticketId)).toBe('CANCELLED');
    expect(state.ticketReleases.some((r) => r.evidenceRef?.startsWith('model-rebound:'))).toBe(false);
    expect(observedInvokeRequests).toHaveLength(1);
    const lastMsg = observedInvokeRequests[0]!.messages.at(-1);
    expect(lastMsg?.contentParts?.[1]).toMatchObject({
      type: 'image_url',
      imageUrl: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'high' },
    });
  });

  it('enforces real kernel state machine (rejecting RELEASED on RESERVED) and cancels undersized RESERVED ticket before re-admission under maxRequests = 1', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-harness-maxreq1-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ maxRequests: 1 });
    const actorId = principalId(randomUUID());
    const reconcilerId = principalId(randomUUID());

    // Occupy the sole capacity slot (maxRequests = 1) with an in-flight ticket
    const blocker = await kernel.requestGatewaySlot({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      idempotencyKey: `blocker-slot:${randomUUID()}`,
      requestKind: 'model.invoke',
      requestKey: 'blocker-req-1',
      requestedTokens: 100,
    });
    expect(blocker.state).toBe('RESERVED');

    // Verify in-memory double enforces real kernel rule: releaseOrObserveTicket('RELEASED') MUST reject RESERVED
    await expect(
      kernel.releaseOrObserveTicket({
        companyId: state.companyId,
        actorPrincipalId: reconcilerId,
        idempotencyKey: `invalid-release:${blocker.ticketId}`,
        ticketId: blocker.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'must-reject-reserved',
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'INVALID_STATE_TRANSITION' });

    await kernel.markTicketHandoff({
      companyId: state.companyId,
      actorPrincipalId: actorId,
      idempotencyKey: `blocker-handoff:${blocker.ticketId}`,
      ticketId: blocker.ticketId,
    });

    const timeline: string[] = [];
    const tracedKernel: RuntimeKernelPort = {
      ...kernel,
      async cancelQueuedTicket(input) {
        timeline.push(`cancel:${input.ticketId}`);
        return await kernel.cancelQueuedTicket!(input);
      },
      async requestGatewaySlot(input) {
        timeline.push(`slot:${input.requestKey}`);
        return await kernel.requestGatewaySlot(input);
      },
    };

    let prepareCalls = 0;
    const caps: ModelCapabilities = {
      providerId: 'mock-provider',
      modelId: 'mock-model-v1',
      maxContextTokens: 16_384,
      maxOutputTokens: 2_048,
      supportsStreaming: true,
      supportsJsonMode: true,
      supportsToolCalls: true,
    };
    const modelGateway: ModelGatewayPort = {
      describe: () => caps,
      listModels: () => [caps],
      async *invokeStream() {
        const text = JSON.stringify({
          type: 'complete',
          summary: 'maxRequests=1 complete',
          outputText: 'ok',
        });
        yield { type: 'chunk', delta: text, index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: text,
          usage: {
            inputTokens: 1_400,
            outputTokens: 20,
            costMicroUsd: nonNegativeMicroUsd(50n),
          },
          usageReported: true,
        };
      },
    };

    const harness = new AgentHarness({
      kernel: tracedKernel,
      modelGateway,
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
      prepareModelRequest: ({ messages }) => {
        prepareCalls += 1;
        return {
          messages,
          additionalInputTokens: prepareCalls === 1 ? 400 : 1_100,
        };
      },
    });

    const commonInput = {
      companyId: state.companyId,
      actorPrincipalId: actorId,
      reconcilerPrincipalId: reconcilerId,
      stepId: state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal' as const,
      minQualityScore: 70,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    };

    // 1. Step parks in QUEUED because blocker occupies maxRequests = 1
    const parked = await harness.executeStep(commonInput);
    expect(parked.status).toBe('WAITING_QUOTA');
    if (parked.status !== 'WAITING_QUOTA') {
      throw new Error('Expected WAITING_QUOTA');
    }
    expect(state.ticketStates.get(parked.ticketId)).toBe('QUEUED');

    // 2. Blocker completes -> kernel automatically promotes parked.ticketId to RESERVED (occupying the 1 slot!)
    await kernel.releaseOrObserveTicket({
      companyId: state.companyId,
      actorPrincipalId: reconcilerId,
      idempotencyKey: `blocker-release:${blocker.ticketId}`,
      ticketId: blocker.ticketId,
      outcome: 'RELEASED',
      evidenceRef: 'blocker-done',
    });
    expect(state.ticketStates.get(parked.ticketId)).toBe('RESERVED');

    // 3. Step resumes with expanded request (+1100 > +400):
    //    Must cancel parked.ticketId (RESERVED -> CANCELLED) BEFORE requesting the replacement slot,
    //    otherwise maxRequests = 1 would queue the replacement behind itself!
    const resumed = await harness.executeStep(commonInput);
    expect(resumed.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(state.ticketStates.get(parked.ticketId)).toBe('CANCELLED');
    expect(state.ticketCancellations).toHaveLength(1);
    expect(state.ticketCancellations[0]?.ticketId).toBe(parked.ticketId);
    expect(state.slotRequests).toHaveLength(3); // blocker + parked + replacement
    expect(timeline).toHaveLength(3); // slot(parked), cancel(parked), slot(replacement)
    expect(timeline[1]).toBe(`cancel:${parked.ticketId}`);
    expect(timeline[2]).toMatch(/^slot:/);
  });

  it('fails closed without re-admission when undersized ticket cancellation fails or returns non-terminal state, and proceeds when already expired', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-harness-cancel-fail-'));
    tempDirs.push(dir);

    const makeHarnessInput = (state: InMemoryKernelState) => ({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      reconcilerPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal' as const,
      minQualityScore: 70,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    const parkUndersized = async (
      kernel: RuntimeKernelPort,
      state: InMemoryKernelState,
      prepareTokens: { current: number },
    ) => {
      const harness = new AgentHarness({
        kernel,
        modelGateway: new MockModelProvider({
          scriptedResponses: [
            {
              chunks: [
                JSON.stringify({
                  type: 'complete',
                  summary: 'ok',
                  outputText: 'done',
                }),
              ],
            },
          ],
        }),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        prepareModelRequest: ({ messages }) => ({
          messages,
          additionalInputTokens: prepareTokens.current,
        }),
      });
      const input = makeHarnessInput(state);
      const parked = await harness.executeStep(input);
      if (parked.status !== 'WAITING_QUOTA') {
        throw new Error('Expected WAITING_QUOTA');
      }
      state.promoteTicket(parked.ticketId);
      state.nextSlotState = 'RESERVED';
      prepareTokens.current = 1_200;
      return { harness, input, parked };
    };

    // Case A: cancelQueuedTicket throws error -> must NOT be swallowed and must NOT call requestGatewaySlot
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'QUEUED' });
      const prepareTokens = { current: 400 };
      const { input } = await parkUndersized(kernel, state, prepareTokens);

      const failingCancelKernel: RuntimeKernelPort = {
        ...kernel,
        async cancelQueuedTicket() {
          throw new OpcError('COMPANY_STOPPED', 'Company stopped during cancellation');
        },
      };

      await expect(
        new AgentHarness({
          kernel: failingCancelKernel,
          modelGateway: new MockModelProvider(),
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
          prepareModelRequest: ({ messages }) => ({
            messages,
            additionalInputTokens: prepareTokens.current,
          }),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'COMPANY_STOPPED' });
      expect(state.slotRequests).toHaveLength(1);
    }

    // Case B: cancelQueuedTicket returns non-terminal state ('RESERVED') -> must fail closed before requestGatewaySlot
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'QUEUED' });
      const prepareTokens = { current: 400 };
      const { input } = await parkUndersized(kernel, state, prepareTokens);

      const nonTerminalKernel: RuntimeKernelPort = {
        ...kernel,
        async cancelQueuedTicket(cancelInput) {
          return { ticketId: cancelInput.ticketId, state: 'RESERVED' };
        },
      };

      await expect(
        new AgentHarness({
          kernel: nonTerminalKernel,
          modelGateway: new MockModelProvider(),
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
          prepareModelRequest: ({ messages }) => ({
            messages,
            additionalInputTokens: prepareTokens.current,
          }),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'INVALID_STATE_TRANSITION' });
      expect(state.slotRequests).toHaveLength(1);
    }

    // Case C: cancelQueuedTicket omitted on RuntimeKernelPort -> must fail closed before requestGatewaySlot
    // and preserve pendingQuotaTicketId in the persisted checkpoint
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'QUEUED' });
      const prepareTokens = { current: 400 };
      const { input, parked } = await parkUndersized(kernel, state, prepareTokens);

      const { cancelQueuedTicket: _omitted, ...kernelWithoutCancel } = kernel;
      await expect(
        new AgentHarness({
          kernel: kernelWithoutCancel,
          modelGateway: new MockModelProvider(),
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
          prepareModelRequest: ({ messages }) => ({
            messages,
            additionalInputTokens: prepareTokens.current,
          }),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
      expect(state.slotRequests).toHaveLength(1);
      expect(state.checkpoints.at(-1)?.payload['pendingQuotaTicketId']).toBe(parked.ticketId);
    }

    // Case D: cancelQueuedTicket throws INVALID_STATE_TRANSITION for non-terminal HANDOFF_MARKED -> must throw and not re-admit
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'QUEUED' });
      const prepareTokens = { current: 400 };
      const { input, parked } = await parkUndersized(kernel, state, prepareTokens);
      await kernel.markTicketHandoff({
        companyId: state.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `force-handoff:${parked.ticketId}`,
        ticketId: parked.ticketId,
      });

      await expect(
        new AgentHarness({
          kernel,
          modelGateway: new MockModelProvider(),
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
          prepareModelRequest: ({ messages }) => ({
            messages,
            additionalInputTokens: prepareTokens.current,
          }),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'INVALID_STATE_TRANSITION' });
      expect(state.slotRequests).toHaveLength(1);
      expect(state.ticketStates.get(parked.ticketId)).toBe('HANDOFF_MARKED');
    }

    // Case E: promoted ticket already expired to EXPIRED while parked -> cancelQueuedTicket throws
    // INVALID_STATE_TRANSITION with { state: 'EXPIRED' } (terminal!), so re-admission succeeds
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'QUEUED' });
      const prepareTokens = { current: 400 };
      const { harness, input, parked } = await parkUndersized(kernel, state, prepareTokens);
      state.expireTicket(parked.ticketId);

      const resumed = await harness.executeStep(input);
      expect(resumed.status).toBe('SUBMITTED_FOR_VERIFICATION');
      expect(state.ticketStates.get(parked.ticketId)).toBe('EXPIRED');
      expect(state.slotRequests).toHaveLength(2);
    }
  });

  it('F-002: cancels unstarted RESERVED ticket when markTicketHandoff rejects on both fresh and promoted paths without invoking modelGateway', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-harness-handoff-cancel-'));
    tempDirs.push(dir);

    const caps: ModelCapabilities = {
      providerId: 'mock-provider',
      modelId: 'mock-model-v1',
      maxContextTokens: 16_384,
      maxOutputTokens: 2_048,
      supportsStreaming: true,
      supportsJsonMode: true,
      supportsToolCalls: true,
    };

    const makeCountingModelGateway = () => {
      let invokeCount = 0;
      const gateway: ModelGatewayPort = {
        describe: () => caps,
        listModels: () => [caps],
        async *invokeStream() {
          invokeCount += 1;
          const text = JSON.stringify({
            type: 'complete',
            summary: 'unexpected model call',
            outputText: 'unexpected',
          });
          yield { type: 'chunk', delta: text, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: text,
            usage: {
              inputTokens: 100,
              outputTokens: 10,
              costMicroUsd: nonNegativeMicroUsd(10n),
            },
            usageReported: true,
          };
        },
      };
      return { gateway, getInvokeCount: () => invokeCount };
    };

    const makeInput = (state: InMemoryKernelState) => ({
      companyId: state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      reconcilerPrincipalId: principalId(randomUUID()),
      stepId: state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal' as const,
      minQualityScore: 70,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    // Case A (Fresh ticket): requestGatewaySlot returns RESERVED, markTicketHandoff throws RESOURCE_BUSY
    // -> cancelQueuedTicket is called with that fresh ticketId, modelGateway.invokeStream called 0 times,
    // and RESOURCE_BUSY is propagated!
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'RESERVED' });
      let freshTicketId: TicketId | null = null;
      const busyHandoffKernel: RuntimeKernelPort = {
        ...kernel,
        async requestGatewaySlot(slotInput) {
          const res = await kernel.requestGatewaySlot(slotInput);
          freshTicketId = res.ticketId;
          return res;
        },
        async markTicketHandoff(handoffInput) {
          throw new OpcError('RESOURCE_BUSY', 'Provider rule reached at handoff', {
            ticketId: handoffInput.ticketId,
          });
        },
      };

      const { gateway, getInvokeCount } = makeCountingModelGateway();
      const input = makeInput(state);

      await expect(
        new AgentHarness({
          kernel: busyHandoffKernel,
          modelGateway: gateway,
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'RESOURCE_BUSY' });

      expect(freshTicketId).not.toBeNull();
      expect(state.ticketCancellations).toHaveLength(1);
      expect(state.ticketCancellations[0]?.ticketId).toBe(freshTicketId);
      expect(state.ticketCancellations[0]?.actorPrincipalId).toBe(input.actorPrincipalId);
      expect(state.ticketCancellations[0]?.reason?.startsWith('handoff-failed:')).toBe(true);
      expect(state.ticketStates.get(freshTicketId!)).toBe('CANCELLED');
      expect(getInvokeCount()).toBe(0);
    }

    // Case B (Promoted ticket): pendingQuotaTicketId is RESERVED, markTicketHandoff throws RESOURCE_BUSY
    // -> cancelQueuedTicket is called with promoted ticketId, modelGateway.invokeStream called 0 times,
    // no fresh requestGatewaySlot call occurs, and RESOURCE_BUSY is preserved!
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'QUEUED' });
      const { gateway, getInvokeCount } = makeCountingModelGateway();
      const input = makeInput(state);

      const parked = await new AgentHarness({
        kernel,
        modelGateway: gateway,
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
      }).executeStep(input);
      expect(parked.status).toBe('WAITING_QUOTA');
      if (parked.status !== 'WAITING_QUOTA') {
        throw new Error('Expected WAITING_QUOTA');
      }

      state.promoteTicket(parked.ticketId);
      expect(state.ticketStates.get(parked.ticketId)).toBe('RESERVED');

      const busyPromotedKernel: RuntimeKernelPort = {
        ...kernel,
        async markTicketHandoff(handoffInput) {
          throw new OpcError('RESOURCE_BUSY', 'Post-reservation provider rule blocks handoff', {
            ticketId: handoffInput.ticketId,
          });
        },
      };

      await expect(
        new AgentHarness({
          kernel: busyPromotedKernel,
          modelGateway: gateway,
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'RESOURCE_BUSY' });

      expect(state.slotRequests).toHaveLength(1);
      expect(state.ticketCancellations).toHaveLength(1);
      expect(state.ticketCancellations[0]?.ticketId).toBe(parked.ticketId);
      expect(state.ticketCancellations[0]?.reason?.startsWith('handoff-failed:')).toBe(true);
      expect(state.ticketStates.get(parked.ticketId)).toBe('CANCELLED');
      expect(getInvokeCount()).toBe(0);
    }

    // Case C (Benign cleanup error preservation): if cancelQueuedTicket fails with a benign terminal
    // state or COMPANY_STOPPED error, the original markTicketHandoff error is still preserved.
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'RESERVED' });
      const { gateway, getInvokeCount } = makeCountingModelGateway();
      const input = makeInput(state);
      let cancelAttempted = 0;

      const benignCleanupKernel: RuntimeKernelPort = {
        ...kernel,
        async markTicketHandoff(handoffInput) {
          throw new OpcError('RESOURCE_BUSY', 'Rule limit hit at handoff', {
            ticketId: handoffInput.ticketId,
          });
        },
        async cancelQueuedTicket(cancelInput) {
          cancelAttempted += 1;
          throw new OpcError('INVALID_STATE_TRANSITION', 'Cannot cancel ticket in state EXPIRED', {
            ticketId: cancelInput.ticketId,
            state: 'EXPIRED',
          });
        },
      };

      await expect(
        new AgentHarness({
          kernel: benignCleanupKernel,
          modelGateway: gateway,
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'RESOURCE_BUSY' });

      expect(cancelAttempted).toBe(1);
      expect(getInvokeCount()).toBe(0);
    }

    // Case D (Unexpected cleanup error preservation): even if cancelQueuedTicket fails with an
    // unexpected DB/transport error, the original markTicketHandoff error is preserved and rethrown.
    {
      const { kernel, state } = createInMemoryKernel({ nextSlotState: 'RESERVED' });
      const { gateway, getInvokeCount } = makeCountingModelGateway();
      const input = makeInput(state);
      let cancelAttempted = 0;

      const unexpectedCleanupKernel: RuntimeKernelPort = {
        ...kernel,
        async markTicketHandoff(handoffInput) {
          throw new OpcError('RESOURCE_BUSY', 'Rule limit hit at handoff', {
            ticketId: handoffInput.ticketId,
          });
        },
        async cancelQueuedTicket() {
          cancelAttempted += 1;
          throw new Error('transient cleanup database connection dropped');
        },
      };

      await expect(
        new AgentHarness({
          kernel: unexpectedCleanupKernel,
          modelGateway: gateway,
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
        }).executeStep(input),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'RESOURCE_BUSY' });

      expect(cancelAttempted).toBe(1);
      expect(getInvokeCount()).toBe(0);
    }
  });

  it('blocks unattended prepare_action with VALIDATION_ERROR without calling kernel.prepareAction when blockUnconfiguredOutboundDispatch is true and actionAdapter is undefined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-block-unattended-'));
    tempDirs.push(dir);

    const { kernel, state } = createInMemoryKernel({ executionTier: 'T2' });
    let prepareActionCalls = 0;
    const spiedKernel: RuntimeKernelPort = {
      ...kernel,
      async prepareAction(input) {
        prepareActionCalls += 1;
        return await kernel.prepareAction(input);
      },
    };

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        {
          chunks: [
            JSON.stringify({
              type: 'prepare_action',
              capabilityRef: 'webhook.dispatch',
              businessKey: 'bk-unattended-blocked',
              params: { url: 'https://example.test/hook' },
            }),
          ],
        },
      ],
    });

    await expect(
      new AgentHarness({
        kernel: spiedKernel,
        modelGateway,
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        unattendedActionCapabilities: ['webhook.dispatch'],
        blockUnconfiguredOutboundDispatch: true,
      }).executeStep({
        companyId: state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: expect.stringMatching(/External action adapter is not configured/),
    });

    expect(prepareActionCalls).toBe(0);
    expect(state.preparedActions).toHaveLength(0);
    expect(state.submittedResults).toHaveLength(0);
  });

  it('blocks resuming an already-approved (PREPARED+ACTIVE or AUTHORIZED+ACTIVE) outbound action without actionAdapter when blockUnconfiguredOutboundDispatch is true', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-block-approved-resume-'));
    tempDirs.push(dir);

    for (const intentStatus of ['PREPARED', 'AUTHORIZED'] as const) {
      const base = createInMemoryKernel({ executionTier: 'T2' });
      const aid = actionId(randomUUID());
      const apid = approvalId(randomUUID());

      base.state.checkpoints.push({
        checkpointId: randomUUID(),
        taskId: base.state.taskId,
        stepId: base.state.stepId,
        runId: runId(randomUUID()),
        leaseId: leaseId(randomUUID()),
        seqNo: '1',
        payload: {
          schemaVersion: 1,
          iteration: 1,
          workingState: { stepInput: base.state.stepInput },
          evidenceRefs: [],
          episodicHistory: [],
          completedActionKeys: {
            [`email.send:bk-approved-${intentStatus}`]: {
              actionIntentId: aid,
              approvalId: apid,
              status: intentStatus,
              requiresApproval: true,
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
        artifactId: null,
        createdAt: new Date().toISOString(),
      });

      const commitAction = vi.fn(
        async (_input: KernelCommitActionInput): Promise<KernelCommitActionResult> => {
          throw new Error('commitAction must not be called when actionAdapter is undefined');
        },
      );
      const markAttemptHandoff = vi.fn(
        async (
          _input: KernelMarkAttemptHandoffInput,
        ): Promise<KernelMarkAttemptHandoffResult> => {
          throw new Error('markAttemptHandoff must not be called when actionAdapter is undefined');
        },
      );
      const recordAttemptOutcome = vi.fn(
        async (
          _input: KernelRecordAttemptOutcomeInput,
        ): Promise<KernelRecordAttemptOutcomeResult> => {
          throw new Error('recordAttemptOutcome must not be called when actionAdapter is undefined');
        },
      );

      const kernelWithApprovedIntent: RuntimeKernelPort = {
        ...base.kernel,
        async getActionIntent() {
          return {
            actionIntentId: aid,
            capabilityRef: 'email.send',
            businessKey: `bk-approved-${intentStatus}`,
            params: { to: 'ops@example.test' },
            status: intentStatus,
            requiresApproval: true,
            latestApprovalId: apid,
            latestApprovalStatus: 'ACTIVE',
            attempts: [],
          };
        },
        commitAction,
        markAttemptHandoff,
        recordAttemptOutcome,
      };

      const modelGateway = new MockModelProvider({
        scriptedResponses: [
          { chunks: [JSON.stringify({ type: 'complete', outputText: 'must not run', summary: 'No' })] },
        ],
      });

      await expect(
        new AgentHarness({
          kernel: kernelWithApprovedIntent,
          modelGateway,
          mcpGateway: new MockMcpServer(),
          artifactStore: new LocalArtifactStore(dir),
          blockUnconfiguredOutboundDispatch: true,
        }).executeStep({
          companyId: base.state.companyId,
          actorPrincipalId: principalId(randomUUID()),
          stepId: base.state.stepId,
          constitutionPolicy: 'Policy.',
          goalAcceptance: 'Goal.',
          taskContract: 'Contract.',
          profileCandidates: DEFAULT_PROFILES,
          allowedDataRegions: ['us-east-1'],
          dataSensitivity: 'internal',
          minQualityScore: 80,
          remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
        message: expect.stringMatching(/External action adapter is not configured/),
      });

      expect(commitAction).not.toHaveBeenCalled();
      expect(markAttemptHandoff).not.toHaveBeenCalled();
      expect(recordAttemptOutcome).not.toHaveBeenCalled();
      expect(modelGateway.getCalls()).toHaveLength(0);
      expect(base.state.submittedResults).toHaveLength(0);
    }
  });

  it('blocks resuming a pending outbound action when getActionIntent is undefined and blockUnconfiguredOutboundDispatch is true', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-block-no-getintent-'));
    tempDirs.push(dir);

    const base = createInMemoryKernel({ executionTier: 'T2' });
    const aid = actionId(randomUUID());
    const apid = approvalId(randomUUID());

    base.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: base.state.taskId,
      stepId: base.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: base.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'email.send:bk-missing-get-intent': {
            actionIntentId: aid,
            approvalId: apid,
            status: 'PREPARED',
            requiresApproval: true,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });

    // Explicitly verify getActionIntent is undefined on base.kernel
    expect(base.kernel.getActionIntent).toBeUndefined();

    const modelGateway = new MockModelProvider({
      scriptedResponses: [
        { chunks: [JSON.stringify({ type: 'complete', outputText: 'must not run', summary: 'No' })] },
      ],
    });

    await expect(
      new AgentHarness({
        kernel: base.kernel,
        modelGateway,
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        blockUnconfiguredOutboundDispatch: true,
      }).executeStep({
        companyId: base.state.companyId,
        actorPrincipalId: principalId(randomUUID()),
        stepId: base.state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: expect.stringMatching(/External action adapter is not configured/),
    });

    expect(modelGateway.getCalls()).toHaveLength(0);
    expect(base.state.submittedResults).toHaveLength(0);
  });

  it('refreshes stale approvalId and scopes commitKey/handoffKey/outcomeKey when retrying a RETRY_READY action (PR1-P1-01)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-retry-ready-'));
    tempDirs.push(dir);

    // Part A: Approval-required action fails on attempt 1 -> transitions to RETRY_READY with new approvalId2 -> retries cleanly
    const baseA = createInMemoryKernel({ executionTier: 'T2' });
    const actorIdA = principalId(randomUUID());
    const aidA = actionId(randomUUID());
    const approvalId1 = approvalId(randomUUID());
    const approvalId2 = approvalId(randomUUID());
    const attemptId1 = `att-1-${randomUUID()}`;
    const attemptId2 = `att-2-${randomUUID()}`;

    let currentIntentStatus: KernelActionIntentView['status'] = 'PREPARED';
    let currentApprovalId: ApprovalId | null = approvalId1;
    let currentApprovalStatus: KernelActionIntentView['latestApprovalStatus'] = 'PENDING';
    const attemptViews: Array<{
      dispatchAttemptId: string;
      status: string;
      leaseId?: LeaseId | null;
      approvalId?: ApprovalId | null;
    }> = [];

    const commitReceiptCache = new Map<string, KernelCommitActionResult>();
    const handoffReceiptCache = new Map<string, KernelMarkAttemptHandoffResult>();
    const outcomeReceiptCache = new Map<string, KernelRecordAttemptOutcomeResult>();

    const commitCalls: KernelCommitActionInput[] = [];
    const handoffCalls: KernelMarkAttemptHandoffInput[] = [];
    const outcomeCalls: KernelRecordAttemptOutcomeInput[] = [];
    const dispatchedAttempts: string[] = [];

    const kernelA: RuntimeKernelPort = {
      ...baseA.kernel,
      async prepareAction(input) {
        baseA.state.preparedActions.push(input);
        const paramsHash = createHash('sha256')
          .update(canonicalizeJson(input.params), 'utf8')
          .digest('hex');
        return {
          actionIntentId: aidA,
          status: 'PREPARED',
          paramsHash,
          requiresApproval: true,
          approvalId: approvalId1,
          approvalExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      },
      async getActionIntent() {
        return {
          actionIntentId: aidA,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-retry-approval-1',
          params: { target: 'https://hooks.example.test/retry' },
          status: currentIntentStatus,
          requiresApproval: true,
          latestApprovalId: currentApprovalId,
          latestApprovalStatus: currentApprovalStatus,
          attempts: attemptViews.map((a) => ({ ...a })),
        };
      },
      async commitAction(input) {
        commitCalls.push(input);
        const existingReceipt = commitReceiptCache.get(input.idempotencyKey);
        if (existingReceipt !== undefined) {
          // Simulate attempt 1's cached receipt (CONFLICT_CAS / non-dispatchable if replayed!)
          return { ...existingReceipt, replayed: true };
        }
        if (input.approvalId !== currentApprovalId || currentApprovalStatus !== 'ACTIVE') {
          throw new OpcError('INVALID_STATE_TRANSITION', 'Approval is exhausted or stale', {
            approvalId: input.approvalId,
            expectedApprovalId: currentApprovalId,
            approvalStatus: currentApprovalStatus,
          });
        }
        const dispatchAttemptId = attemptViews.length === 0 ? attemptId1 : attemptId2;
        currentApprovalStatus = 'EXHAUSTED';
        currentIntentStatus = 'DISPATCH_INTENT';
        attemptViews.push({
          dispatchAttemptId,
          status: 'AUTHORIZED',
          leaseId: input.leaseId,
          approvalId: input.approvalId ?? null,
        });
        const res: KernelCommitActionResult = {
          actionIntentId: aidA,
          dispatchAttemptId,
          approvalStatus: 'EXHAUSTED',
          intentStatus: 'DISPATCH_INTENT',
          replayed: false,
        };
        commitReceiptCache.set(input.idempotencyKey, res);
        return res;
      },
      async markAttemptHandoff(input) {
        handoffCalls.push(input);
        const existing = handoffReceiptCache.get(input.idempotencyKey);
        if (existing !== undefined) {
          return { ...existing, replayed: true };
        }
        const att = attemptViews.find((a) => a.dispatchAttemptId === input.dispatchAttemptId);
        if (att !== undefined) {
          att.status = 'HANDOFF_MARKED';
        }
        currentIntentStatus = 'DISPATCHED';
        const res: KernelMarkAttemptHandoffResult = {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'HANDOFF_MARKED',
          intentStatus: 'DISPATCHED',
          replayed: false,
        };
        handoffReceiptCache.set(input.idempotencyKey, res);
        return res;
      },
      async recordAttemptOutcome(input) {
        outcomeCalls.push(input);
        const existing = outcomeReceiptCache.get(input.idempotencyKey);
        if (existing !== undefined) {
          return { ...existing, replayed: true };
        }
        const att = attemptViews.find((a) => a.dispatchAttemptId === input.dispatchAttemptId);
        if (att !== undefined) {
          att.status = input.outcome;
        }
        currentIntentStatus = input.outcome === 'EFFECT_CONFIRMED' ? 'SUCCEEDED' : 'UNKNOWN';
        const res: KernelRecordAttemptOutcomeResult = {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: input.outcome,
          intentStatus: currentIntentStatus,
          replayed: false,
        };
        outcomeReceiptCache.set(input.idempotencyKey, res);
        return res;
      },
    };

    let failFirstDispatch = true;
    const actionAdapterA: ExternalActionAdapterPort = {
      async dispatch(req) {
        dispatchedAttempts.push(req.dispatchAttemptId);
        if (failFirstDispatch) {
          failFirstDispatch = false;
          throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Upstream 503 transient failure');
        }
        return { providerAccount: 'webhook-acct', receiptKey: `rcpt:${req.dispatchAttemptId}` };
      },
    };

    const runStepA = async (responses: readonly string[]) =>
      await new AgentHarness({
        kernel: kernelA,
        modelGateway: new MockModelProvider({
          scriptedResponses: responses.map((r) => ({ chunks: [r] })),
        }),
        mcpGateway: new MockMcpServer(),
        artifactStore: new LocalArtifactStore(dir),
        actionAdapter: actionAdapterA,
      }).executeStep({
        companyId: baseA.state.companyId,
        actorPrincipalId: actorIdA,
        stepId: baseA.state.stepId,
        constitutionPolicy: 'Policy.',
        goalAcceptance: 'Goal.',
        taskContract: 'Contract.',
        profileCandidates: DEFAULT_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
      });

    // 1. Prepare action -> parks WAITING_APPROVAL with approvalId1
    const res1 = await runStepA([
      JSON.stringify({
        type: 'prepare_action',
        capabilityRef: 'webhook.dispatch',
        businessKey: 'bk-retry-approval-1',
        params: { target: 'https://hooks.example.test/retry' },
      }),
    ]);
    expect(res1.status).toBe('WAITING_APPROVAL');
    if (res1.status === 'WAITING_APPROVAL') {
      expect(res1.approvalId).toBe(approvalId1);
    }

    // 2. Approve attempt 1 -> resume -> dispatch fails -> attempt 1 marked UNKNOWN
    currentIntentStatus = 'AUTHORIZED';
    currentApprovalStatus = 'ACTIVE';
    await expect(runStepA([])).rejects.toThrow('Upstream 503 transient failure');
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0]?.approvalId).toBe(approvalId1);
    expect(commitCalls[0]?.idempotencyKey).toBe(`action-commit:${aidA}`);
    expect(handoffCalls).toHaveLength(1);
    expect(handoffCalls[0]?.idempotencyKey).toBe(`action-handoff:${aidA}`);
    expect(outcomeCalls).toHaveLength(1);
    expect(outcomeCalls[0]?.idempotencyKey).toBe(`action-outcome:${aidA}`);

    // 3. Reconcile attempt 1 to NO_EFFECT -> intent becomes RETRY_READY, and operator issues fresh approvalId2
    attemptViews[0]!.status = 'NO_EFFECT';
    currentIntentStatus = 'RETRY_READY';
    currentApprovalId = approvalId2;
    currentApprovalStatus = 'ACTIVE';

    // 4. Resume step -> MUST refresh approvalId to approvalId2, skip stale attempt-1 receipts, and complete!
    const res2 = await runStepA([
      JSON.stringify({
        type: 'complete',
        outputText: 'Retry succeeded with fresh approval',
        summary: 'Completed on retry',
      }),
    ]);
    expect(res2.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(commitCalls).toHaveLength(2);
    expect(commitCalls[1]?.approvalId).toBe(approvalId2);
    expect(commitCalls[1]?.idempotencyKey).not.toBe(commitCalls[0]?.idempotencyKey);
    expect(commitCalls[1]?.idempotencyKey).toBe(
      `action-commit:${aidA}:attempt:2:approval:${approvalId2}`,
    );
    expect(handoffCalls).toHaveLength(2);
    expect(handoffCalls[1]?.dispatchAttemptId).toBe(attemptId2);
    expect(handoffCalls[1]?.idempotencyKey).toBe(`action-handoff:${aidA}:${attemptId2}`);
    expect(outcomeCalls).toHaveLength(2);
    expect(outcomeCalls[1]?.dispatchAttemptId).toBe(attemptId2);
    expect(outcomeCalls[1]?.idempotencyKey).toBe(`action-outcome:${aidA}:${attemptId2}`);
    expect(dispatchedAttempts).toEqual([attemptId1, attemptId2]);

    const finalSavedActions = baseA.state.checkpoints.at(-1)?.payload[
      'completedActionKeys'
    ] as Record<string, { approvalId: ApprovalId | null; status: string }>;
    expect(finalSavedActions['webhook.dispatch:bk-retry-approval-1']).toMatchObject({
      approvalId: approvalId2,
      status: 'SUCCEEDED',
    });

    // Part B: Unattended RETRY_READY retry (approvalId: null) also uses distinct attempt-scoped keys
    const baseB = createInMemoryKernel({ executionTier: 'T2' });
    const aidB = actionId(randomUUID());
    const attemptB1 = `att-b1-${randomUUID()}`;
    const attemptB2 = `att-b2-${randomUUID()}`;
    const commitKeysB: string[] = [];
    const handoffKeysB: string[] = [];
    const outcomeKeysB: string[] = [];

    baseB.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: baseB.state.taskId,
      stepId: baseB.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: baseB.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'webhook.dispatch:bk-retry-unattended': {
            actionIntentId: aidB,
            approvalId: null,
            status: 'DISPATCH_INTENT',
            requiresApproval: false,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });

    let bIntentStatus: KernelActionIntentView['status'] = 'RETRY_READY';
    const bAttempts: Array<{
      dispatchAttemptId: string;
      status: string;
      leaseId?: LeaseId | null;
      approvalId?: ApprovalId | null;
    }> = [{ dispatchAttemptId: attemptB1, status: 'NOT_SENT', approvalId: null }];

    const kernelB: RuntimeKernelPort = {
      ...baseB.kernel,
      async getActionIntent() {
        return {
          actionIntentId: aidB,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-retry-unattended',
          params: {},
          status: bIntentStatus,
          requiresApproval: false,
          latestApprovalId: null,
          latestApprovalStatus: null,
          attempts: bAttempts.map((a) => ({ ...a })),
        };
      },
      async commitAction(input) {
        commitKeysB.push(input.idempotencyKey);
        if (input.idempotencyKey === `action-commit:${aidB}`) {
          throw new Error('Attempt 1 key must not be reused on RETRY_READY');
        }
        bIntentStatus = 'DISPATCH_INTENT';
        bAttempts.push({
          dispatchAttemptId: attemptB2,
          status: 'AUTHORIZED',
          leaseId: input.leaseId,
          approvalId: null,
        });
        return {
          actionIntentId: aidB,
          dispatchAttemptId: attemptB2,
          approvalStatus: null,
          intentStatus: 'DISPATCH_INTENT',
          replayed: false,
        };
      },
      async markAttemptHandoff(input) {
        handoffKeysB.push(input.idempotencyKey);
        bAttempts[1]!.status = 'HANDOFF_MARKED';
        bIntentStatus = 'DISPATCHED';
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'HANDOFF_MARKED',
          intentStatus: 'DISPATCHED',
          replayed: false,
        };
      },
      async recordAttemptOutcome(input) {
        outcomeKeysB.push(input.idempotencyKey);
        bAttempts[1]!.status = input.outcome;
        bIntentStatus = 'SUCCEEDED';
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: input.outcome,
          intentStatus: 'SUCCEEDED',
          replayed: false,
        };
      },
    };

    const resB = await new AgentHarness({
      kernel: kernelB,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'complete',
                outputText: 'Unattended retry succeeded',
                summary: 'Done.',
              }),
            ],
          },
        ],
      }),
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
      actionAdapter: {
        async dispatch(req) {
          return { providerAccount: 'mock', receiptKey: `rcpt:${req.dispatchAttemptId}` };
        },
      },
      unattendedActionCapabilities: ['webhook.dispatch'],
    }).executeStep({
      companyId: baseB.state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: baseB.state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resB.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(commitKeysB).toEqual([`action-commit:${aidB}:attempt:2`]);
    expect(handoffKeysB).toEqual([`action-handoff:${aidB}:${attemptB2}`]);
    expect(outcomeKeysB).toEqual([`action-outcome:${aidB}:${attemptB2}`]);
  });

  it('replays attempt-1 handoff and outcome receipts stored under legacy action-handoff:<id> / action-outcome:<id> keys without re-entering dispatch (A1:F-002)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opc-runtime-legacy-receipt-'));
    tempDirs.push(dir);

    // Part A: Replay against pre-existing legacy handoff receipt (`action-handoff:<id>`) skips external dispatch cleanly
    const baseA = createInMemoryKernel({ executionTier: 'T2' });
    const aidA = actionId(randomUUID());
    const attemptA1 = `att-legacy-1-${randomUUID()}`;

    baseA.state.checkpoints.push({
      checkpointId: randomUUID(),
      taskId: baseA.state.taskId,
      stepId: baseA.state.stepId,
      runId: runId(randomUUID()),
      leaseId: leaseId(randomUUID()),
      seqNo: '1',
      payload: {
        schemaVersion: 1,
        iteration: 1,
        workingState: { stepInput: baseA.state.stepInput },
        evidenceRefs: [],
        episodicHistory: [],
        completedActionKeys: {
          'webhook.dispatch:bk-legacy-handoff': {
            actionIntentId: aidA,
            approvalId: null,
            status: 'AUTHORIZED',
            requiresApproval: false,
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
      artifactId: null,
      createdAt: new Date().toISOString(),
    });

    const handoffKeysA: string[] = [];
    const outcomeKeysA: string[] = [];
    let dispatchedA = 0;
    let getIntentCallsA = 0;
    const legacyHandoffKeyA = `action-handoff:${aidA}`;
    const legacyHandoffReceipts = new Map<string, KernelMarkAttemptHandoffResult>([
      [
        legacyHandoffKeyA,
        {
          dispatchAttemptId: attemptA1,
          attemptStatus: 'HANDOFF_MARKED',
          intentStatus: 'DISPATCHED',
          replayed: true,
        },
      ],
    ]);

    const kernelA: RuntimeKernelPort = {
      ...baseA.kernel,
      async getActionIntent() {
        getIntentCallsA += 1;
        return {
          actionIntentId: aidA,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-legacy-handoff',
          params: {},
          status: getIntentCallsA === 1 ? 'DISPATCH_INTENT' : 'SUCCEEDED',
          requiresApproval: false,
          latestApprovalId: null,
          latestApprovalStatus: null,
          attempts: [
            {
              dispatchAttemptId: attemptA1,
              attemptNo: 1,
              status: getIntentCallsA === 1 ? 'AUTHORIZED' : 'EFFECT_CONFIRMED',
              leaseId: baseA.state.currentLeaseId,
              approvalId: null,
            },
          ],
        };
      },
      async commitAction(input) {
        return {
          actionIntentId: input.actionIntentId,
          dispatchAttemptId: attemptA1,
          attemptNo: 1,
          approvalStatus: null,
          intentStatus: 'DISPATCH_INTENT',
          replayed: true,
        };
      },
      async markAttemptHandoff(input) {
        handoffKeysA.push(input.idempotencyKey);
        const existing = legacyHandoffReceipts.get(input.idempotencyKey);
        if (existing !== undefined) {
          return { ...existing, replayed: true };
        }
        throw new Error(`Expected legacy handoff key ${legacyHandoffKeyA}, got ${input.idempotencyKey}`);
      },
      async recordAttemptOutcome(input) {
        outcomeKeysA.push(input.idempotencyKey);
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: input.outcome,
          intentStatus: 'SUCCEEDED',
          replayed: false,
        };
      },
    };

    const resA = await new AgentHarness({
      kernel: kernelA,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'complete',
                outputText: 'Replayed legacy handoff receipt cleanly',
                summary: 'Done.',
              }),
            ],
          },
        ],
      }),
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
      actionAdapter: {
        async dispatch() {
          dispatchedA += 1;
          return { providerAccount: 'mock', receiptKey: 'must-not-dispatch' };
        },
      },
      unattendedActionCapabilities: ['webhook.dispatch'],
    }).executeStep({
      companyId: baseA.state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: baseA.state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resA.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(handoffKeysA).toEqual([`action-handoff:${aidA}`]);
    expect(outcomeKeysA).toEqual([]);
    expect(dispatchedA).toBe(0);

    // Part B: Attempt 1 sends exact legacy handoff & outcome keys (`action-handoff:<id>` / `action-outcome:<id>`)
    // and replays cleanly against an already-recorded legacy outcome receipt (`action-outcome:<id>`).
    const baseB = createInMemoryKernel({ executionTier: 'T2' });
    const aidB = actionId(randomUUID());
    const attemptB1 = `att-legacy-b1-${randomUUID()}`;
    const commitKeysB: string[] = [];
    const handoffKeysB: string[] = [];
    const outcomeKeysB: string[] = [];
    let bIntentStatus: KernelActionIntentView['status'] = 'AUTHORIZED';
    const bAttempts: Array<{
      dispatchAttemptId: string;
      attemptNo?: number;
      status: string;
      leaseId?: LeaseId | null;
      approvalId?: ApprovalId | null;
    }> = [];
    const legacyOutcomeKeyB = `action-outcome:${aidB}`;
    const legacyOutcomeReceipts = new Map<string, KernelRecordAttemptOutcomeResult>([
      [
        legacyOutcomeKeyB,
        {
          dispatchAttemptId: attemptB1,
          attemptStatus: 'EFFECT_CONFIRMED',
          intentStatus: 'SUCCEEDED',
          replayed: true,
        },
      ],
    ]);

    const kernelB: RuntimeKernelPort = {
      ...baseB.kernel,
      async prepareAction(input) {
        baseB.state.preparedActions.push(input);
        const paramsHash = createHash('sha256')
          .update(canonicalizeJson(input.params), 'utf8')
          .digest('hex');
        return {
          actionIntentId: aidB,
          status: 'AUTHORIZED',
          paramsHash,
          requiresApproval: false,
          approvalId: null,
          approvalExpiresAt: null,
        };
      },
      async getActionIntent() {
        return {
          actionIntentId: aidB,
          capabilityRef: 'webhook.dispatch',
          businessKey: 'bk-legacy-outcome',
          params: { target: 'https://hooks.example.test/legacy' },
          status: bIntentStatus,
          requiresApproval: false,
          latestApprovalId: null,
          latestApprovalStatus: null,
          attempts: bAttempts.map((a) => ({ ...a })),
        };
      },
      async commitAction(input) {
        commitKeysB.push(input.idempotencyKey);
        bIntentStatus = 'DISPATCH_INTENT';
        bAttempts.push({
          dispatchAttemptId: attemptB1,
          attemptNo: 1,
          status: 'AUTHORIZED',
          leaseId: input.leaseId,
          approvalId: null,
        });
        return {
          actionIntentId: aidB,
          dispatchAttemptId: attemptB1,
          attemptNo: 1,
          approvalStatus: null,
          intentStatus: 'DISPATCH_INTENT',
          replayed: false,
        };
      },
      async markAttemptHandoff(input) {
        handoffKeysB.push(input.idempotencyKey);
        bAttempts[0]!.status = 'HANDOFF_MARKED';
        bIntentStatus = 'DISPATCHED';
        return {
          dispatchAttemptId: input.dispatchAttemptId,
          attemptStatus: 'HANDOFF_MARKED',
          intentStatus: 'DISPATCHED',
          replayed: false,
        };
      },
      async recordAttemptOutcome(input) {
        outcomeKeysB.push(input.idempotencyKey);
        const existing = legacyOutcomeReceipts.get(input.idempotencyKey);
        bAttempts[0]!.status = input.outcome;
        bIntentStatus = 'SUCCEEDED';
        if (existing !== undefined) {
          return { ...existing, replayed: true };
        }
        throw new Error(`Expected legacy outcome key ${legacyOutcomeKeyB}, got ${input.idempotencyKey}`);
      },
    };

    const resB = await new AgentHarness({
      kernel: kernelB,
      modelGateway: new MockModelProvider({
        scriptedResponses: [
          {
            chunks: [
              JSON.stringify({
                type: 'prepare_action',
                capabilityRef: 'webhook.dispatch',
                businessKey: 'bk-legacy-outcome',
                params: { target: 'https://hooks.example.test/legacy' },
              }),
            ],
          },
          {
            chunks: [
              JSON.stringify({
                type: 'complete',
                outputText: 'Attempt 1 legacy keys and outcome replay verified',
                summary: 'Completed.',
              }),
            ],
          },
        ],
      }),
      mcpGateway: new MockMcpServer(),
      artifactStore: new LocalArtifactStore(dir),
      actionAdapter: {
        async dispatch(req) {
          return { providerAccount: 'mock', receiptKey: `rcpt:${req.dispatchAttemptId}` };
        },
      },
      unattendedActionCapabilities: ['webhook.dispatch'],
    }).executeStep({
      companyId: baseB.state.companyId,
      actorPrincipalId: principalId(randomUUID()),
      stepId: baseB.state.stepId,
      constitutionPolicy: 'Policy.',
      goalAcceptance: 'Goal.',
      taskContract: 'Contract.',
      profileCandidates: DEFAULT_PROFILES,
      allowedDataRegions: ['us-east-1'],
      dataSensitivity: 'internal',
      minQualityScore: 80,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
    });

    expect(resB.status).toBe('SUBMITTED_FOR_VERIFICATION');
    expect(commitKeysB).toEqual([`action-commit:${aidB}`]);
    expect(handoffKeysB).toEqual([`action-handoff:${aidB}`]);
    expect(outcomeKeysB).toEqual([`action-outcome:${aidB}`]);
  });
});
