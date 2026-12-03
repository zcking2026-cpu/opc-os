import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  WebhookNotificationAdapter,
  signWebhookBody,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ModelGatewayPort,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  ackEvents,
  addProviderLimitRule,
  claimStep,
  commitAction,
  configureEventSubscription,
  createPgPool,
  createPrincipal,
  getLatestStepCheckpoint,
  grantPermission,
  markAttemptHandoff,
  markTicketHandoff,
  openEnvelope,
  prepareAction,
  readEvents,
  reconcileFact,
  recordAttemptOutcome,
  registerArtifact,
  registerProviderAccount,
  releaseOrObserveTicket,
  requestGatewaySlot,
  reserveBudget,
  settleUsage,
  submitStepOutcome,
  wakeDueWaits,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  AgentHarness,
  type ExecutionProfileCandidate,
  type KernelClaimStepInput,
  type KernelClaimStepResult,
  type KernelHeartbeatInput,
  type KernelHeartbeatResult,
  type KernelLoadCheckpointInput,
  type KernelMarkTicketHandoffInput,
  type KernelMarkTicketHandoffResult,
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
} from '../../packages/runtime/src/index.js';
import {
  OpcError,
  actionId as toActionId,
  approvalId as toApprovalId,
  canonicalizeJson,
  microUsd,
  nonNegativeMicroUsd,
  stepId as toStepId,
  taskId as toTaskId,
  ticketId as toTicketId,
  type CompanyId,
  type PrincipalId,
  type StepId,
} from '../../packages/shared/src/index.js';

type PgPool = ReturnType<typeof createPgPool>;

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

interface KernelRuntimeBridge extends RuntimeKernelPort {
  getLatestClaim(targetStepId: StepId): KernelClaimStepResult | undefined;
}

function createKernelRuntimePort(deps: {
  readonly bus: CommandBus;
  readonly defaultReconcilerPrincipalId: PrincipalId;
  readonly onAfterClaim?: (claim: KernelClaimStepResult) => Promise<void>;
}): KernelRuntimeBridge {
  const latestClaims = new Map<StepId, KernelClaimStepResult>();

  return {
    getLatestClaim(targetStepId: StepId): KernelClaimStepResult | undefined {
      return latestClaims.get(targetStepId);
    },

    async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
      const execResult = await claimStep(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: input.stepId,
        idempotencyKey: input.idempotencyKey,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
      });
      latestClaims.set(input.stepId, execResult.result);
      if (deps.onAfterClaim !== undefined) {
        await deps.onAfterClaim(execResult.result);
      }
      return execResult.result;
    },

    async loadLatestCheckpoint(
      input: KernelLoadCheckpointInput,
    ): Promise<KernelStepCheckpointView | null> {
      const execResult = await getLatestStepCheckpoint(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: input.stepId,
      });
      return execResult.result;
    },

    async saveCheckpoint(input: KernelSaveCheckpointInput): Promise<KernelSaveCheckpointResult> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'checkpoint',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
      });
      if (execResult.result.kind !== 'checkpoint') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        checkpointId: execResult.result.checkpointId,
        seqNo: execResult.result.seqNo,
        artifactId: execResult.result.artifactId,
        createdAt: execResult.result.createdAt,
      };
    },

    async heartbeat(input: KernelHeartbeatInput): Promise<KernelHeartbeatResult> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'heartbeat',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
      });
      if (execResult.result.kind !== 'heartbeat') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        expiresAt: execResult.result.expiresAt,
        lastHeartbeatAt: execResult.result.lastHeartbeatAt,
      };
    },

    async registerWait(input: KernelRegisterWaitInput): Promise<KernelRegisterWaitResult> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'register_wait',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        anchorId: input.anchorId,
        anchorSequence: input.anchorSequence,
        waitKind: input.waitKind,
        ...(input.matchEventType !== undefined ? { matchEventType: input.matchEventType } : {}),
        ...(input.matchCorrelationKey !== undefined
          ? { matchCorrelationKey: input.matchCorrelationKey }
          : {}),
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
        ...(input.deadlineAtIso !== undefined ? { deadlineAtIso: input.deadlineAtIso } : {}),
        ...(input.checkpointPayload !== undefined
          ? { checkpointPayload: input.checkpointPayload }
          : {}),
        ...(input.checkpointArtifactId !== undefined
          ? { checkpointArtifactId: input.checkpointArtifactId }
          : {}),
      });
      if (execResult.result.kind !== 'register_wait') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        waitId: execResult.result.waitId,
        waitState: execResult.result.waitState,
        stepStatus: execResult.result.stepStatus,
        runStatus: execResult.result.runStatus,
        wokenImmediately: execResult.result.wokenImmediately,
        matchedEventId: execResult.result.matchedEventId,
        checkpointId: execResult.result.checkpointId,
      };
    },

    async submitStepResult(
      input: KernelSubmitStepResultInput,
    ): Promise<KernelSubmitStepResultOutput> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'submit_result',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        ...(input.output !== undefined ? { output: input.output } : {}),
        ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
      });
      if (execResult.result.kind !== 'submit_result') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        stepResultId: execResult.result.stepResultId,
        verdict: execResult.result.verdict,
        stepStatus: execResult.result.stepStatus,
        taskStatus: execResult.result.taskStatus,
        artifactId: execResult.result.artifactId,
      };
    },

    async requestGatewaySlot(
      input: KernelRequestGatewaySlotInput,
    ): Promise<KernelRequestGatewaySlotResult> {
      const execResult = await requestGatewaySlot(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.leaseId !== undefined ? { leaseId: input.leaseId } : {}),
        ...(input.providerAccountId !== undefined
          ? { providerAccountId: input.providerAccountId }
          : {}),
        ...(input.deploymentRef !== undefined ? { deploymentRef: input.deploymentRef } : {}),
        requestKind: input.requestKind,
        requestKey: input.requestKey,
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
        ...(input.requestedTokens !== undefined ? { requestedTokens: input.requestedTokens } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: input.requestTimeoutMs }
          : {}),
        ...(input.dispatchTtlMs !== undefined ? { dispatchTtlMs: input.dispatchTtlMs } : {}),
      });
      return {
        ticketId: execResult.result.ticketId,
        state: execResult.result.state,
        queueSeq: execResult.result.queueSeq,
        expiresAtIso: execResult.result.expiresAtIso,
        admittedAtIso: execResult.result.admittedAtIso,
        dispatchExpiresAtIso: execResult.result.dispatchExpiresAtIso,
      };
    },

    async markTicketHandoff(
      input: KernelMarkTicketHandoffInput,
    ): Promise<KernelMarkTicketHandoffResult> {
      const execResult = await markTicketHandoff(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        ticketId: input.ticketId,
        ...(input.expectedStopEpoch !== undefined
          ? { expectedStopEpoch: input.expectedStopEpoch }
          : {}),
        ...(input.leaseId !== undefined ? { leaseId: input.leaseId } : {}),
        ...(input.fencingEpoch !== undefined ? { fencingEpoch: input.fencingEpoch } : {}),
      });
      return {
        ticketId: execResult.result.ticketId,
        state: execResult.result.state,
      };
    },

    async releaseOrObserveTicket(
      input: KernelReleaseOrObserveTicketInput,
    ): Promise<KernelReleaseOrObserveTicketResult> {
      const actorPrincipalId = input.actorPrincipalId ?? deps.defaultReconcilerPrincipalId;
      const execResult = await releaseOrObserveTicket(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        ticketId: input.ticketId,
        outcome: input.outcome,
        ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef } : {}),
      });
      return {
        ticketId: execResult.result.ticketId,
        state: execResult.result.state,
      };
    },

    async prepareAction(input: KernelPrepareActionInput): Promise<KernelPrepareActionResult> {
      const params: Record<string, unknown> =
        input.targetRef !== undefined && input.params['targetRef'] === undefined
          ? { ...input.params, targetRef: input.targetRef }
          : input.params;
      const execResult = await prepareAction(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        taskId: input.taskId,
        stepId: input.stepId,
        runId: input.runId,
        capabilityRef: input.capabilityRef,
        businessKey: input.businessKey,
        params,
        ...(input.reservationId !== undefined ? { reservationId: input.reservationId } : {}),
        ...(input.estimatedCostMicroUsd !== undefined
          ? { estimatedCostMicroUsd: input.estimatedCostMicroUsd }
          : {}),
        ...(input.requiresApproval !== undefined
          ? { requiresApproval: input.requiresApproval }
          : {}),
      });
      return {
        actionIntentId: execResult.result.actionIntentId,
        status: execResult.result.status,
        paramsHash: execResult.result.paramsHash,
        requiresApproval: execResult.result.requiresApproval,
        approvalId: execResult.result.approvalId,
        approvalExpiresAt: execResult.result.approvalExpiresAt,
      };
    },

    async registerArtifact(input: KernelRegisterArtifactInput): Promise<KernelRegisterArtifactResult> {
      const execResult = await registerArtifact(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        taskId: input.taskId,
        ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.leaseId !== undefined ? { leaseId: input.leaseId } : {}),
        ...(input.fencingEpoch !== undefined ? { fencingEpoch: input.fencingEpoch } : {}),
        logicalId: input.logicalId,
        contentHash: input.contentHash,
        storageRef: input.storageRef,
        byteLength: input.byteLength,
        ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
      });
      return {
        artifactId: execResult.result.artifactId,
        version: execResult.result.version,
        contentHash: execResult.result.contentHash,
        storageRef: execResult.result.storageRef,
        byteLength: execResult.result.byteLength,
      };
    },
  };
}

type ScriptedSseTurn =
  | {
      readonly kind: 'stream';
      readonly chunks: readonly string[];
      readonly promptTokens: number;
      readonly completionTokens: number;
    }
  | {
      readonly kind: 'drop_mid_stream';
      readonly partialChunk: string;
    };

interface RecordedModelRequest {
  readonly index: number;
  readonly url: string;
  readonly body: Record<string, unknown>;
}

async function startLoopbackSseModelServer(
  resolveTurn: (callIndex: number, body: Record<string, unknown>) => ScriptedSseTurn,
): Promise<{
  readonly baseUrl: string;
  readonly requests: RecordedModelRequest[];
  readonly close: () => Promise<void>;
}> {
  const requests: RecordedModelRequest[] = [];
  let callIndex = 0;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawChunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => rawChunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(rawChunks).toString('utf8');
      const parsedBody =
        rawBody.trim().length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const currentIdx = callIndex;
      callIndex += 1;
      requests.push({
        index: currentIdx,
        url: req.url ?? '/',
        body: parsedBody,
      });

      const turn = resolveTurn(currentIdx, parsedBody);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });

      if (turn.kind === 'drop_mid_stream') {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${currentIdx}`,
            choices: [{ delta: { content: turn.partialChunk } }],
          })}\n\n`,
        );
        // Simulate abrupt mid-stream crash / socket drop before [DONE]
        setTimeout(() => {
          res.destroy();
        }, 15);
        return;
      }

      for (const delta of turn.chunks) {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${currentIdx}`,
            choices: [{ delta: { content: delta } }],
          })}\n\n`,
        );
      }

      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${currentIdx}`,
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: turn.promptTokens,
            completion_tokens: turn.completionTokens,
            total_tokens: turn.promptTokens + turn.completionTokens,
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

interface CapturedWebhookDelivery {
  readonly headers: IncomingMessage['headers'];
  readonly rawBody: string;
  readonly json: Record<string, unknown>;
}

async function startLoopbackWebhookReceiver(): Promise<{
  readonly url: string;
  readonly deliveries: CapturedWebhookDelivery[];
  readonly waitForCount: (targetCount: number, timeoutMs?: number) => Promise<void>;
  readonly close: () => Promise<void>;
}> {
  const deliveries: CapturedWebhookDelivery[] = [];
  const waiters: Array<{ readonly targetCount: number; readonly resolve: () => void }> = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      deliveries.push({
        headers: req.headers,
        rawBody,
        json: parsed,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));

      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (deliveries.length >= w.targetCount) {
          waiters.splice(i, 1);
          w.resolve();
        }
      }
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}/webhook`,
    deliveries,
    waitForCount: async (targetCount: number, timeoutMs = 4_000): Promise<void> => {
      if (deliveries.length >= targetCount) {
        return;
      }
      await Promise.race([
        new Promise<void>((resolveWait) => {
          waiters.push({ targetCount, resolve: resolveWait });
        }),
        new Promise<never>((_, rejectWait) => {
          setTimeout(
            () => rejectWait(new Error(`Timed out waiting for ${targetCount} webhook deliveries`)),
            timeoutMs,
          );
        }),
      ]);
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST' | 'PUT';
    readonly token?: string;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {
    ...(options.extraHeaders ?? {}),
  };
  if (options.token !== undefined) {
    headers['authorization'] = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(url, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await response.json()) as T;
  return { status: response.status, json };
}

async function waitForLeaseExpiredInPg(pool: PgPool, targetLeaseId: string): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const check = await pool.query<{ readonly is_expired: boolean }>(
      'SELECT (expires_at <= clock_timestamp()) AS is_expired FROM opc.lease WHERE id = $1',
      [targetLeaseId],
    );
    if (check.rows[0]?.is_expired === true) {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Lease ${targetLeaseId} did not expire within deadline`);
}

function splitIntoChunks(text: string, parts: number): string[] {
  const size = Math.max(1, Math.ceil(text.length / parts));
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    out.push(text.slice(i, i + size));
  }
  return out;
}

interface CustomMcpToolEntry {
  readonly descriptor: McpToolDescriptor;
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
  ) => Promise<Readonly<Record<string, unknown>>>;
}

function createExtendedMcpGateway(
  extraTools: ReadonlyMap<string, CustomMcpToolEntry>,
): McpGatewayPort {
  const baseGateway = new ManagedMcpGateway();
  return {
    async listTools(): Promise<McpToolDescriptor[]> {
      return [
        ...(await baseGateway.listTools()),
        ...Array.from(extraTools.values(), (entry) => entry.descriptor),
      ];
    },
    async callTool(req: McpToolCallRequest, signal?: AbortSignal): Promise<McpToolCallResult> {
      const custom = extraTools.get(req.toolName);
      if (custom !== undefined) {
        const startedAt = performance.now();
        const output = await custom.execute(req.arguments);
        return {
          callId: req.callId,
          toolName: req.toolName,
          isError: false,
          output,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      }
      return await baseGateway.callTool(req, signal);
    },
  };
}

function requireNonEmptyStringArg(
  args: Readonly<Record<string, unknown>>,
  field: string,
): string {
  const value = args[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `Tool argument "${field}" must be a non-empty string`, {
      field,
    });
  }
  return value.trim();
}

const E2E_PROFILES: readonly ExecutionProfileCandidate[] = [
  {
    profileId: 't0-deterministic-mcp',
    supportedTiers: ['T0'],
    modelId: null,
    providerId: null,
    dataRegions: ['us-east-1'],
    capabilities: ['text.dedupe_lines'],
    maxSensitivity: 'restricted',
    qualityScore: 100,
    expectedLatencyMs: 10,
    expectedModelCostMicroUsd: microUsd(0n),
  },
  {
    profileId: 't2-gpt4o-mini-loopback',
    supportedTiers: ['T1', 'T2', 'T3'],
    modelId: 'gpt-4o-mini-loopback',
    providerId: 'openai-loopback',
    dataRegions: ['us-east-1'],
    capabilities: ['streaming', 'json_mode', 'tool_calls'],
    maxSensitivity: 'confidential',
    qualityScore: 90,
    expectedLatencyMs: 150,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(1_000n),
  },
];

describe('Phase 1 End-to-End Acceptance Suite', () => {
  const tempDirs: string[] = [];
  const cleanupCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cb of cleanupCallbacks.splice(0).reverse()) {
      await cb().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('Vertical Slice 1: Zero-Cost T0 deterministic closure (opc init -> HTTP API -> AgentHarness + ManagedMcpGateway -> LocalArtifactStore -> Verifier SoD -> Task COMPLETED)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-e2e-vs1-'));
      tempDirs.push(artifactDir);

      // 1. Bootstrap via real `opc init` CLI
      const initRes = await runCli(
        [
          'init',
          '--name',
          'Vertical Slice 1 Corp',
          '--founder-name',
          'VS1 Founder',
          '--cap-micro-usd',
          '10000000',
          '--max-agents',
          '5',
          '--max-requests',
          '3',
          '--max-queued',
          '10',
          '--max-wait-ms',
          '5000',
          '--idempotency-key',
          'e2e-vs1-init',
        ],
        { pool },
      );
      expect(initRes.exitCode).toBe(0);
      const seeded = JSON.parse(initRes.stdout) as {
        companyId: CompanyId;
        founderPrincipalId: PrincipalId;
        founderToken: string | null;
        t0WorkerPrincipalId: PrincipalId;
        t0WorkerToken: string | null;
        budgetAccountId: string;
        capMicroUsd: string;
        quotaPolicy: { maxAgents: number; maxRequests: number; maxQueued: number; maxWaitMs: number };
      };
      expect(seeded.founderToken).toMatch(/^opc_tok_/);
      expect(seeded.t0WorkerToken).toMatch(/^opc_tok_/);
      expect(seeded.quotaPolicy).toEqual({
        maxAgents: 5,
        maxRequests: 3,
        maxQueued: 10,
        maxWaitMs: 5000,
      });

      const founderToken = seeded.founderToken!;
      const t0WorkerToken = seeded.t0WorkerToken!;
      const bus = new CommandBus(pool);

      // Grant `step.verify` to T0 worker so producer self-verification hits SoD (`SEPARATION_OF_DUTIES_VIOLATION`) rather than missing grant
      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: seeded.t0WorkerPrincipalId,
        permission: 'step.verify',
        idempotencyKey: 'vs1-grant-t0-verify',
      });

      // Create independent human Verifier + service Reconciler
      const verifierRes = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'vs1-create-verifier',
        kind: 'human',
        name: 'VS1-Independent-Verifier',
        permissions: ['step.verify', 'task.transition', 'view.query'],
        issueApiToken: true,
      });
      const verifierToken = verifierRes.result.apiToken!;

      const reconcilerRes = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'vs1-create-reconciler',
        kind: 'service',
        name: 'VS1-Service-Reconciler',
        permissions: ['action.reconcile', 'view.query'],
      });

      // 2. Boot live Fastify server over TCP loopback
      const app = createOpcServer({ pool, bus });
      cleanupCallbacks.push(async () => {
        await app.close();
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      // 3. Create task via HTTP POST /api/tasks + test idempotent replay & IDEMPOTENCY_CONFLICT
      const taskBody = {
        title: 'VS1 Deterministic Dedupe Task',
        goal: 'Deduplicate lines deterministically at T0 without any LLM invocation',
        idempotencyKey: 'vs1-create-task-key',
        steps: [
          {
            stepKey: 'dedupe',
            title: 'Deduplicate lines',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'alpha\nbeta\nalpha\n' },
          },
        ],
      };

      const createRes = await httpJson<{
        taskId: string;
        status: string;
        version: number;
        replayed: boolean;
        steps: Array<{ stepId: string; stepKey: string }>;
      }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: founderToken,
        body: taskBody,
      });
      expect(createRes.status).toBe(201);
      expect(createRes.json.replayed).toBe(false);
      expect(createRes.json.status).toBe('DRAFT');
      const createdTaskId = toTaskId(createRes.json.taskId);
      const createdStepId = toStepId(createRes.json.steps[0]!.stepId);

      // Duplicate idempotencyKey + identical payload replays safely (200)
      const replayRes = await httpJson<{ taskId: string; replayed: boolean }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: founderToken,
        body: taskBody,
      });
      expect(replayRes.status).toBe(200);
      expect(replayRes.json.replayed).toBe(true);
      expect(replayRes.json.taskId).toBe(createdTaskId);

      // Same idempotencyKey + mutated params rejected (409 IDEMPOTENCY_CONFLICT)
      const conflictRes = await httpJson<{ error: { code: string } }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: founderToken,
        body: {
          ...taskBody,
          title: 'Mutated Title For Conflict',
        },
      });
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.json.error.code).toBe('IDEMPOTENCY_CONFLICT');

      // Transition DRAFT -> READY
      const readyRes = await httpJson<{ status: string; version: number }>(
        `${baseUrl}/api/tasks/${createdTaskId}/transition`,
        {
          method: 'POST',
          token: founderToken,
          body: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'vs1-ready-1',
          },
        },
      );
      expect(readyRes.status).toBe(200);
      expect(readyRes.json.status).toBe('READY');
      expect(readyRes.json.version).toBe(2);

      // 4. Execute T0 step via AgentHarness with strict failing ModelGatewayPort spy
      let modelInvokeAttempts = 0;
      const failIfInvokedModelGateway: ModelGatewayPort = {
        describe() {
          return {
            providerId: 'forbidden-t0-spy',
            modelId: 'gpt-4o-mini-loopback',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: true,
            maxContextTokens: 128_000,
            maxOutputTokens: 16_384,
          };
        },
        async *invokeStream() {
          modelInvokeAttempts += 1;
          throw new Error('ModelGatewayPort MUST NOT be invoked for T0 deterministic steps');
        },
      };

      const artifactStore = new LocalArtifactStore(artifactDir);
      const mcpGateway = new ManagedMcpGateway();
      const kernelPort = createKernelRuntimePort({
        bus,
        defaultReconcilerPrincipalId: reconcilerRes.result.principalId,
      });
      const harness = new AgentHarness({
        kernel: kernelPort,
        modelGateway: failIfInvokedModelGateway,
        mcpGateway,
        artifactStore,
      });

      const execResult = await harness.executeStep({
        companyId: seeded.companyId,
        actorPrincipalId: seeded.t0WorkerPrincipalId,
        reconcilerPrincipalId: reconcilerRes.result.principalId,
        stepId: createdStepId,
        constitutionPolicy: 'Follow OPC OS deterministic T0 execution.',
        goalAcceptance: 'Deduplicate lines preserving order.',
        taskContract: 'Execute text.dedupe_lines.',
        profileCandidates: E2E_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: microUsd(0n),
      });

      expect(execResult.status).toBe('SUBMITTED_FOR_VERIFICATION');
      expect(modelInvokeAttempts).toBe(0);
      if (execResult.status !== 'SUBMITTED_FOR_VERIFICATION') {
        throw new Error('Expected SUBMITTED_FOR_VERIFICATION');
      }
      expect(execResult.modelCalls).toBe(0);
      expect(execResult.totalModelCostMicroUsd).toBe(0n);
      expect(execResult.totalToolCostMicroUsd).toBe(0n);

      // Verify zero gateway tickets & zero usage entries for T0 run
      const ticketCountRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.agent_request_ticket WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(ticketCountRes.rows[0]?.cnt).toBe('0');

      const usageCountRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.usage_entry WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(usageCountRes.rows[0]?.cnt).toBe('0');

      // Verify LocalArtifactStore bytes + SHA-256 parity with DB artifact_version
      const verifiedBytes = await artifactStore.readVerified(
        execResult.storageRef,
        execResult.contentHash,
      );
      const expectedCanonical = canonicalizeJson({ text: 'alpha\nbeta\n', removedCount: 1 });
      expect(Buffer.from(verifiedBytes).toString('utf8')).toBe(expectedCanonical);
      const parsedArtifact = JSON.parse(Buffer.from(verifiedBytes).toString('utf8')) as {
        text: string;
        removedCount: number;
      };
      expect(parsedArtifact).toEqual({
        text: 'alpha\nbeta\n',
        removedCount: 1,
      });

      const computedSha = createHash('sha256').update(verifiedBytes).digest('hex');
      const artRow = await pool.query<{
        readonly content_hash: string;
        readonly storage_ref: string;
        readonly byte_length: string;
        readonly verification_ref: string | null;
      }>(
        `SELECT content_hash, storage_ref, byte_length::text, verification_ref
         FROM opc.artifact_version
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, execResult.artifactId],
      );
      expect(artRow.rows[0]).toEqual({
        content_hash: computedSha,
        storage_ref: execResult.storageRef,
        byte_length: String(verifiedBytes.byteLength),
        verification_ref: null,
      });

      // 5. Producer self-verification rejected by SoD (403 SEPARATION_OF_DUTIES_VIOLATION)
      const selfVerifyRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/steps/${createdStepId}/verify`,
        {
          method: 'POST',
          token: t0WorkerToken,
          body: {
            verdict: 'PASS',
            evidenceRef: `artifact:${execResult.artifactId}`,
            idempotencyKey: 'vs1-self-verify',
          },
        },
      );
      expect(selfVerifyRes.status).toBe(403);
      expect(selfVerifyRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');

      // 6. Independent Verifier approves step via HTTP POST /api/steps/:id/verify
      const verifyEvidenceRef = `verified-artifact:${execResult.artifactId}:${computedSha}`;
      const independentVerifyRes = await httpJson<{
        verdict: string;
        stepStatus: string;
        taskStatus: string;
      }>(`${baseUrl}/api/steps/${createdStepId}/verify`, {
        method: 'POST',
        token: verifierToken,
        body: {
          verdict: 'PASS',
          evidenceRef: verifyEvidenceRef,
          notes: 'Deterministic T0 dedupe output verified',
          idempotencyKey: 'vs1-indep-verify',
        },
      });
      expect(independentVerifyRes.status).toBe(200);
      expect(independentVerifyRes.json).toMatchObject({
        verdict: 'PASS',
        stepStatus: 'SUCCEEDED',
        taskStatus: 'VERIFYING',
      });

      // Verify artifact_version.verification_ref is bound in PG
      const verifiedArtRow = await pool.query<{ readonly verification_ref: string | null }>(
        'SELECT verification_ref FROM opc.artifact_version WHERE company_id = $1 AND id = $2',
        [seeded.companyId, execResult.artifactId],
      );
      expect(verifiedArtRow.rows[0]?.verification_ref).toBe(verifyEvidenceRef);

      // 7. Complete Task via HTTP POST /api/tasks/:id/transition
      const completeTaskRes = await httpJson<{ status: string; version: number }>(
        `${baseUrl}/api/tasks/${createdTaskId}/transition`,
        {
          method: 'POST',
          token: founderToken,
          body: {
            targetStatus: 'COMPLETED',
            expectedVersion: 4,
            idempotencyKey: 'vs1-complete-task',
          },
        },
      );
      expect(completeTaskRes.status).toBe(200);
      expect(completeTaskRes.json.status).toBe('COMPLETED');
      expect(completeTaskRes.json.version).toBe(5);

      const overviewRes = await httpJson<{
        tasks: Array<{ taskId: string; status: string }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: founderToken,
      });
      expect(overviewRes.status).toBe(200);
      expect(overviewRes.json.tasks[0]).toMatchObject({
        taskId: createdTaskId,
        status: 'COMPLETED',
      });
    });
  });

  it('Vertical Slice 2: Streaming HttpModelGateway + signed Webhook + Human Approval SoD + Action Linearization + ReconcileFact + exact BigInt SettleUsage + Envelope Conservation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-e2e-vs2-'));
      tempDirs.push(artifactDir);

      // 1. Bootstrap Tenant A via `opc init` and Tenant B for cross-tenant security checks
      const initA = await runCli(
        [
          'init',
          '--name',
          'Vertical Slice 2 Corp',
          '--founder-name',
          'VS2 Founder',
          '--cap-micro-usd',
          '5000000',
          '--max-agents',
          '5',
          '--max-requests',
          '3',
          '--max-queued',
          '10',
          '--max-wait-ms',
          '5000',
          '--idempotency-key',
          'e2e-vs2-init-a',
        ],
        { pool },
      );
      expect(initA.exitCode).toBe(0);
      const companyA = JSON.parse(initA.stdout) as {
        companyId: CompanyId;
        founderPrincipalId: PrincipalId;
        founderToken: string | null;
        budgetAccountId: string;
      };
      const founderAToken = companyA.founderToken!;

      const initB = await runCli(
        [
          'init',
          '--name',
          'Tenant B Isolation Corp',
          '--founder-name',
          'Tenant B Founder',
          '--cap-micro-usd',
          '1000000',
          '--max-agents',
          '2',
          '--max-requests',
          '2',
          '--max-queued',
          '5',
          '--max-wait-ms',
          '2000',
          '--idempotency-key',
          'e2e-vs2-init-b',
        ],
        { pool },
      );
      expect(initB.exitCode).toBe(0);
      const companyB = JSON.parse(initB.stdout) as {
        companyId: CompanyId;
        founderPrincipalId: PrincipalId;
        founderToken: string | null;
      };
      const founderBToken = companyB.founderToken!;

      const bus = new CommandBus(pool);

      // T2 worker (`kind: 'service'` with `action.approve` & `step.verify` so SoD catches self-approval/self-verify)
      const t2WorkerRes = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'vs2-worker',
        kind: 'service',
        name: 'VS2-T2-Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'step.verify',
          'action.prepare',
          'action.commit',
          'action.approve',
          'org.request.route',
          'view.query',
        ],
        issueApiToken: true,
      });
      const t2WorkerToken = t2WorkerRes.result.apiToken!;

      const reconcilerRes = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'vs2-reconciler',
        kind: 'service',
        name: 'VS2-Service-Reconciler',
        permissions: ['action.reconcile', 'usage.settle', 'view.query'],
      });

      const verifierRes = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'vs2-verifier',
        kind: 'human',
        name: 'VS2-Independent-Verifier',
        permissions: ['step.verify', 'task.transition', 'view.query'],
        issueApiToken: true,
      });
      const verifierToken = verifierRes.result.apiToken!;

      // Register real ProviderAccount + CONCURRENCY limit rule
      const providerAcctRes = await registerProviderAccount(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'vs2-prov-acct',
        providerName: 'openai-loopback',
        accountFingerprint: 'fp-e2e-vs2-openai',
        credentialRef: 'env://LOOPBACK_OPENAI_KEY',
      });
      const providerAccountId = providerAcctRes.result.providerAccountId;

      await addProviderLimitRule(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'vs2-prov-rule',
        providerAccountId,
        deploymentRef: 'gpt-4o-mini-loopback',
        dimension: 'CONCURRENCY',
        limitValue: 2,
      });

      // Open root budget envelope (2,000,000n micro-USD = $2.00)
      const rootEnvRes = await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'vs2-env-root',
        accountId: companyA.budgetAccountId,
        label: 'VS2 T2 Operating Envelope',
        capMicroUsd: microUsd(2_000_000n),
      });
      const envelopeId = rootEnvRes.result.envelopeId;

      // 2. Start loopback SSE model server, loopback Webhook receiver, and Fastify server
      let preparedActionIntentId: string | null = null;
      let preparedApprovalId: string | null = null;
      const sseServer = await startLoopbackSseModelServer((callIdx) => {
        if (callIdx === 0) {
          const payload = JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'partner.order_dispatch',
            businessKey: 'vs2-order-100',
            targetRef: 'https://partner.example.invalid/orders',
            params: { orderId: 'ord-100', units: 3 },
            requiresApproval: true,
            estimatedCostMicroUsd: '25000',
          });
          return {
            kind: 'stream',
            chunks: splitIntoChunks(payload, 3),
            promptTokens: 120,
            completionTokens: 45,
          };
        }
        if (callIdx === 1) {
          const payload = JSON.stringify({
            type: 'call_tool',
            toolName: 'partner.order_dispatch',
            args: {
              actionIntentId: preparedActionIntentId ?? 'missing',
              approvalId: preparedApprovalId ?? 'missing',
              businessKey: 'vs2-order-100',
            },
          });
          return {
            kind: 'stream',
            chunks: splitIntoChunks(payload, 3),
            promptTokens: 160,
            completionTokens: 30,
          };
        }
        const payload = JSON.stringify({
          type: 'complete',
          outputText: 'Order ord-100 dispatched and reconciled',
          summary: 'Executed approved external order dispatch and verified exact settlement.',
        });
        return {
          kind: 'stream',
          chunks: splitIntoChunks(payload, 3),
          promptTokens: 180,
          completionTokens: 25,
        };
      });
      cleanupCallbacks.push(sseServer.close);

      const webhookSecret = 'whsec_e2e_vs2_secret';
      const webhookReceiver = await startLoopbackWebhookReceiver();
      cleanupCallbacks.push(webhookReceiver.close);

      const notifier = new WebhookNotificationAdapter({
        url: webhookReceiver.url,
        secret: webhookSecret,
        channel: 'generic',
      });

      const app = createOpcServer({ pool, bus, notifier });
      cleanupCallbacks.push(async () => {
        await app.close();
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      // Configure durable outbox subscription for approval_requested notifications
      const notifSubRes = await configureEventSubscription(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        purpose: 'webhook.approval_requested',
        scopeRef: 'action.prepared',
      });

      // 3. Create T2 task via HTTP POST /api/tasks and transition DRAFT -> READY
      const createTaskRes = await httpJson<{
        taskId: string;
        steps: Array<{ stepId: string }>;
      }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: founderAToken,
        body: {
          title: 'VS2 External Order Dispatch',
          goal: 'Dispatch partner order with human approval and exact settlement',
          envelopeId,
          idempotencyKey: 'vs2-create-task',
          steps: [
            {
              stepKey: 'dispatch',
              title: 'Prepare, approve, execute, and complete order dispatch',
              executionTier: 'T2',
              envelopeId,
              input: { orderId: 'ord-100', units: 3 },
            },
          ],
        },
      });
      expect(createTaskRes.status).toBe(201);
      const t2TaskId = toTaskId(createTaskRes.json.taskId);
      const t2StepId = toStepId(createTaskRes.json.steps[0]!.stepId);

      const readyRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${t2TaskId}/transition`,
        {
          method: 'POST',
          token: founderAToken,
          body: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'vs2-ready',
          },
        },
      );
      expect(readyRes.status).toBe(200);

      // Reserve 500,000n micro-USD for this step/action
      const reservationRes = await reserveBudget(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'vs2-reserve-1',
        envelopeId,
        amountMicroUsd: microUsd(500_000n),
        principalId: t2WorkerRes.result.principalId,
        taskId: t2TaskId,
        stepId: t2StepId,
      });
      const reservationId = reservationRes.result.reservationId;

      // 4. Wire HttpModelGateway, ManagedMcpGateway (tracking side-effect count), LocalArtifactStore, RuntimeKernelPort
      const modelGateway = new HttpModelGateway({
        baseUrl: sseServer.baseUrl,
        apiKey: 'loopback-test-key',
        defaultModel: 'gpt-4o-mini-loopback',
        pricingByModel: {
          'gpt-4o-mini-loopback': {
            inputMicroUsdPerMillion: 1_500_000n,
            outputMicroUsdPerMillion: 6_000_000n,
          },
        },
      });

      const kernelPort = createKernelRuntimePort({
        bus,
        defaultReconcilerPrincipalId: reconcilerRes.result.principalId,
      });

      let sideEffectCallCount = 0;
      const mcpGateway = createExtendedMcpGateway(
        new Map([
          [
            'partner.order_dispatch',
            {
              descriptor: {
                name: 'partner.order_dispatch',
                description: 'Linearizes and executes an approved partner order dispatch.',
                riskTier: 'T2',
                idempotent: false,
                inputSchema: {
                  type: 'object',
                  required: ['actionIntentId', 'approvalId', 'businessKey'],
                  properties: {
                    actionIntentId: { type: 'string' },
                    approvalId: { type: 'string' },
                    businessKey: { type: 'string' },
                  },
                },
              },
              execute: async (rawArgs) => {
                const actionIntentArg = toActionId(
                  requireNonEmptyStringArg(rawArgs, 'actionIntentId'),
                );
                const approvalArg = toApprovalId(requireNonEmptyStringArg(rawArgs, 'approvalId'));
                const businessKeyArg = requireNonEmptyStringArg(rawArgs, 'businessKey');

                const activeClaim = kernelPort.getLatestClaim(t2StepId);
                if (activeClaim === undefined) {
                  throw new Error('Missing active claim for step during tool execution');
                }
                const committed = await commitAction(bus, {
                  companyId: companyA.companyId,
                  actorPrincipalId: t2WorkerRes.result.principalId,
                  idempotencyKey: `vs2-commit-${actionIntentArg}`,
                  actionIntentId: actionIntentArg,
                  approvalId: approvalArg,
                  leaseId: activeClaim.leaseId,
                  fencingEpoch: activeClaim.fencingEpoch,
                  reservationId,
                  providerAccount: 'partner-api:prod',
                  providerKey: businessKeyArg,
                });
                await markAttemptHandoff(bus, {
                  companyId: companyA.companyId,
                  actorPrincipalId: t2WorkerRes.result.principalId,
                  idempotencyKey: `vs2-handoff-${committed.result.dispatchAttemptId}`,
                  dispatchAttemptId: committed.result.dispatchAttemptId,
                  leaseId: activeClaim.leaseId,
                  fencingEpoch: activeClaim.fencingEpoch,
                });

                // Simulated external execution strictly AFTER HANDOFF_MARKED
                sideEffectCallCount += 1;
                const externalReceiptKey = `rcpt-${businessKeyArg}-${sideEffectCallCount}`;

                // Simulate ambiguous ACK -> UNKNOWN moves reservation HELD -> AT_RISK
                const unknownOutcome = await recordAttemptOutcome(bus, {
                  companyId: companyA.companyId,
                  actorPrincipalId: t2WorkerRes.result.principalId,
                  idempotencyKey: `vs2-unknown-${committed.result.dispatchAttemptId}`,
                  dispatchAttemptId: committed.result.dispatchAttemptId,
                  outcome: 'UNKNOWN',
                  leaseId: activeClaim.leaseId,
                  fencingEpoch: activeClaim.fencingEpoch,
                  errorDetail: 'Simulated downstream ACK timeout after handoff',
                });
                expect(unknownOutcome.result.reservationStatus).toBe('AT_RISK');

                // Independent service reconciler verifies external fact & confirms EFFECT_CONFIRMED
                const reconciled = await reconcileFact(bus, {
                  companyId: companyA.companyId,
                  actorPrincipalId: reconcilerRes.result.principalId,
                  idempotencyKey: `vs2-reconcile-${committed.result.dispatchAttemptId}`,
                  dispatchAttemptId: committed.result.dispatchAttemptId,
                  resolvedAttemptStatus: 'EFFECT_CONFIRMED',
                  resolvedIntentStatus: 'SUCCEEDED',
                  evidenceRef: `partner-receipt:${externalReceiptKey}`,
                  providerAccount: 'partner-api:prod',
                  receiptKey: externalReceiptKey,
                  evidence: { orderId: 'ord-100', accepted: true },
                });

                return {
                  dispatchAttemptId: committed.result.dispatchAttemptId,
                  attemptStatus: reconciled.result.attemptStatus,
                  intentStatus: reconciled.result.intentStatus,
                  externalReceiptKey,
                };
              },
            },
          ],
        ]),
      );

      const artifactStore = new LocalArtifactStore(artifactDir);
      const harness = new AgentHarness({
        kernel: kernelPort,
        modelGateway,
        mcpGateway,
        artifactStore,
      });

      const stepExecutionInput = {
        companyId: companyA.companyId,
        actorPrincipalId: t2WorkerRes.result.principalId,
        reconcilerPrincipalId: reconcilerRes.result.principalId,
        stepId: t2StepId,
        providerAccountId,
        constitutionPolicy: 'All external side-effects require human approval prior to commit.',
        goalAcceptance: 'Order ord-100 approved, dispatched once, settled accurately.',
        taskContract: 'Prepare action, execute approved partner order dispatch, complete.',
        profileCandidates: E2E_PROFILES,
        allowedDataRegions: ['us-east-1'],
        requiredCapabilities: ['streaming', 'json_mode', 'tool_calls'],
        dataSensitivity: 'confidential' as const,
        minQualityScore: 80,
        remainingBudgetMicroUsd: microUsd(500_000n),
      };

      // 5. Phase A: Harness runs Call 1 -> prepareAction -> parks WAITING_APPROVAL
      const parkedResult = await harness.executeStep(stepExecutionInput);
      expect(parkedResult.status).toBe('WAITING_APPROVAL');
      if (parkedResult.status !== 'WAITING_APPROVAL') {
        throw new Error('Expected WAITING_APPROVAL');
      }
      preparedActionIntentId = parkedResult.actionIntentId;
      preparedApprovalId = parkedResult.approvalId;
      expect(preparedApprovalId).not.toBeNull();
      expect(parkedResult.modelCalls).toBe(1);
      // Call 1 cost: 120 * 1.5 + 45 * 6 = 180 + 270 = 450n
      expect(parkedResult.totalModelCostMicroUsd).toBe(450n);

      // 6. Pump outbox `action.prepared` event -> signed Webhook `approval_requested`
      const outboxBatch = await readEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: notifSubRes.result.subscriptionId,
        generation: notifSubRes.result.generation,
      });
      const preparedEvents = outboxBatch.result.events.filter(
        (ev) => ev.eventType === 'action.prepared' && ev.payload['requiresApproval'] === true,
      );
      expect(preparedEvents).toHaveLength(1);
      const prepEv = preparedEvents[0]!;
      const deliveryReceipt = await notifier.notify({
        eventKind: 'approval_requested',
        companyId: companyA.companyId,
        title: `Approval Required: ${String(prepEv.payload['capabilityRef'])}`,
        summary: `Business key ${String(prepEv.payload['businessKey'])} awaits human approval.`,
        details: prepEv.payload,
        occurredAt: prepEv.createdAtIso,
      });
      expect(deliveryReceipt.delivered).toBe(true);

      await ackEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: notifSubRes.result.subscriptionId,
        generation: notifSubRes.result.generation,
        ackedSeq: outboxBatch.result.latestVisibleSeq,
      });

      await webhookReceiver.waitForCount(1);
      expect(webhookReceiver.deliveries).toHaveLength(1);
      const delivered = webhookReceiver.deliveries[0]!;
      // Verify HMAC signature OUTSIDE HTTP handler callback
      expect(delivered.headers['x-opc-signature']).toBe(
        signWebhookBody(delivered.rawBody, webhookSecret),
      );
      expect(delivered.json).toMatchObject({
        eventKind: 'approval_requested',
        companyId: companyA.companyId,
        details: {
          actionIntentId: parkedResult.actionIntentId,
          approvalId: parkedResult.approvalId,
          capabilityRef: 'partner.order_dispatch',
        },
      });

      // 7. Negative security & SoD gates over HTTP before Founder approves
      const unauthPending = await httpJson(`${baseUrl}/api/approvals/pending`, {
        method: 'GET',
      });
      expect(unauthPending.status).toBe(401);

      const pendingRes = await httpJson<{
        approvals: Array<{
          approvalId: string;
          actionIntentId: string;
          paramsHash: string;
          targetRef: string;
          requesterPrincipalId: string;
        }>;
      }>(`${baseUrl}/api/approvals/pending`, {
        method: 'GET',
        token: founderAToken,
      });
      expect(pendingRes.status).toBe(200);
      expect(pendingRes.json.approvals).toHaveLength(1);
      const pendingApproval = pendingRes.json.approvals[0]!;
      expect(pendingApproval.approvalId).toBe(parkedResult.approvalId);
      expect(pendingApproval.targetRef).toBe('https://partner.example.invalid/orders');
      expect(pendingApproval.requesterPrincipalId).toBe(t2WorkerRes.result.principalId);

      // Cross-tenant & forged headers -> opaque 404 NOT_FOUND_OR_FORBIDDEN
      const forgedCrossTenantApprove = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/approvals/${pendingApproval.approvalId}/approve`,
        {
          method: 'POST',
          token: founderBToken,
          extraHeaders: {
            'x-company-id': companyA.companyId,
            'x-principal-id': companyA.founderPrincipalId,
          },
          body: {
            expectedParamsHash: pendingApproval.paramsHash,
            idempotencyKey: 'vs2-cross-approve',
          },
        },
      );
      expect(forgedCrossTenantApprove.status).toBe(404);
      expect(forgedCrossTenantApprove.json.error.code).toBe('NOT_FOUND_OR_FORBIDDEN');

      // Requester self-approval -> 403 SEPARATION_OF_DUTIES_VIOLATION
      const selfApproveRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/approvals/${pendingApproval.approvalId}/approve`,
        {
          method: 'POST',
          token: t2WorkerToken,
          body: {
            expectedParamsHash: pendingApproval.paramsHash,
            idempotencyKey: 'vs2-self-approve',
          },
        },
      );
      expect(selfApproveRes.status).toBe(403);
      expect(selfApproveRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');

      // 8. Founder approves via HTTP API -> 200
      const founderApproveRes = await httpJson<{
        approvalId: string;
        status: string;
        intentStatus: string;
      }>(`${baseUrl}/api/approvals/${pendingApproval.approvalId}/approve`, {
        method: 'POST',
        token: founderAToken,
        body: {
          expectedParamsHash: pendingApproval.paramsHash,
          reason: 'Approved by founder after webhook notification',
          idempotencyKey: 'vs2-founder-approve',
        },
      });
      expect(founderApproveRes.status).toBe(200);
      expect(founderApproveRes.json).toMatchObject({
        approvalId: pendingApproval.approvalId,
        status: 'ACTIVE',
        intentStatus: 'AUTHORIZED',
      });

      // 9. Wake durable wait & resume T2 step via AgentHarness
      const woken = await wakeDueWaits(pool, companyA.companyId);
      expect(woken.wokenCount).toBe(1);
      expect(woken.woken[0]?.stepId).toBe(t2StepId);

      const resumedResult = await harness.executeStep(stepExecutionInput);
      expect(resumedResult.status).toBe('SUBMITTED_FOR_VERIFICATION');
      if (resumedResult.status !== 'SUBMITTED_FOR_VERIFICATION') {
        throw new Error('Expected SUBMITTED_FOR_VERIFICATION');
      }
      expect(sideEffectCallCount).toBe(1);
      expect(resumedResult.modelCalls).toBe(3);
      // Total streamed cost across 3 calls:
      // Call 1: 120*1.5 + 45*6 = 450n
      // Call 2: 160*1.5 + 30*6 = 240 + 180 = 420n
      // Call 3: 180*1.5 + 25*6 = 270 + 150 = 420n
      // Sum = 1290n micro-USD
      expect(resumedResult.totalModelCostMicroUsd).toBe(1290n);
      expect(resumedResult.totalToolCostMicroUsd).toBe(0n);

      // Verify artifact written by AgentHarness
      const artBytes = await artifactStore.readVerified(
        resumedResult.storageRef,
        resumedResult.contentHash,
      );
      expect(Buffer.from(artBytes).toString('utf8')).toBe('Order ord-100 dispatched and reconciled');

      // 10. Settle exact BigInt micro-USD matching streamed usage
      const settled = await settleUsage(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reconcilerRes.result.principalId,
        idempotencyKey: 'vs2-settle-exact',
        envelopeId,
        reservationId,
        providerAccount: 'openai-loopback',
        billLine: `step:${t2StepId}:model-usage`,
        amountMicroUsd: resumedResult.totalModelCostMicroUsd,
        inputTokens: 460,
        outputTokens: 100,
        modelName: 'gpt-4o-mini-loopback',
        taskId: t2TaskId,
        stepId: t2StepId,
        principalId: t2WorkerRes.result.principalId,
      });
      expect(settled.result.reservationStatus).toBe('SETTLED');
      expect(settled.result.amountMicroUsd).toBe('1290');

      // 11. Independent verification + Task COMPLETED
      const verifyRes = await httpJson<{ verdict: string; stepStatus: string }>(
        `${baseUrl}/api/steps/${t2StepId}/verify`,
        {
          method: 'POST',
          token: verifierToken,
          body: {
            verdict: 'PASS',
            evidenceRef: `artifact:${resumedResult.artifactId}`,
            idempotencyKey: 'vs2-verify-pass',
          },
        },
      );
      expect(verifyRes.status).toBe(200);
      expect(verifyRes.json.stepStatus).toBe('SUCCEEDED');

      // Check current task version from overview before transition
      const preCompleteOverview = await httpJson<{
        tasks: Array<{ taskId: string; status: string; version: number }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: founderAToken,
      });
      expect(preCompleteOverview.status).toBe(200);
      const t2TaskView = preCompleteOverview.json.tasks.find((t) => t.taskId === t2TaskId)!;
      expect(t2TaskView.status).toBe('VERIFYING');

      const completeRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${t2TaskId}/transition`,
        {
          method: 'POST',
          token: founderAToken,
          body: {
            targetStatus: 'COMPLETED',
            expectedVersion: t2TaskView.version,
            idempotencyKey: 'vs2-complete',
          },
        },
      );
      expect(completeRes.status).toBe(200);
      expect(completeRes.json.status).toBe('COMPLETED');

      // 12. Verify GET /api/overview & DB envelope conservation (cap === free + delegated + held + risk + actual)
      const finalOverview = await httpJson<{
        quota: { occupiedSlots: number; queuedCount: number };
        budgets: {
          envelopes: Array<{
            envelopeId: string;
            capMicroUsd: string;
            freeMicroUsd: string;
            delegatedMicroUsd: string;
            heldMicroUsd: string;
            riskMicroUsd: string;
            actualMicroUsd: string;
          }>;
        };
        tasks: Array<{ taskId: string; status: string }>;
        pendingApprovalsCount: number;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: founderAToken,
      });
      expect(finalOverview.status).toBe(200);
      expect(finalOverview.json.pendingApprovalsCount).toBe(0);
      expect(finalOverview.json.quota.occupiedSlots).toBe(0);
      expect(finalOverview.json.quota.queuedCount).toBe(0);
      expect(finalOverview.json.tasks.find((t) => t.taskId === t2TaskId)?.status).toBe('COMPLETED');

      const overviewEnv = finalOverview.json.budgets.envelopes.find(
        (e) => e.envelopeId === envelopeId,
      )!;
      const cap = BigInt(overviewEnv.capMicroUsd);
      const free = BigInt(overviewEnv.freeMicroUsd);
      const delegated = BigInt(overviewEnv.delegatedMicroUsd);
      const held = BigInt(overviewEnv.heldMicroUsd);
      const risk = BigInt(overviewEnv.riskMicroUsd);
      const actual = BigInt(overviewEnv.actualMicroUsd);

      expect(cap).toBe(2_000_000n);
      expect(actual).toBe(1290n);
      expect(held).toBe(0n);
      expect(risk).toBe(0n);
      expect(delegated).toBe(0n);
      expect(free).toBe(cap - actual);
      expect(cap).toBe(free + delegated + held + risk + actual);

      const dbEnvRow = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly delegated: string;
        readonly held: string;
        readonly risk: string;
        readonly actual: string;
      }>(
        `SELECT cap::text, free::text, delegated::text, held::text, risk::text, actual::text
         FROM opc.envelope
         WHERE company_id = $1 AND id = $2`,
        [companyA.companyId, envelopeId],
      );
      expect(dbEnvRow.rows[0]).toEqual({
        cap: '2000000',
        free: String(2_000_000n - 1290n),
        delegated: '0',
        held: '0',
        risk: '0',
        actual: '1290',
      });

      const vs2ActionRow = await pool.query<{ readonly status: string }>(
        `SELECT status
         FROM opc.action_intent
         WHERE company_id = $1 AND business_key = 'vs2-order-100'`,
        [companyA.companyId],
      );
      expect(vs2ActionRow.rows[0]?.status).toBe('SUCCEEDED');

      const vs2AttemptRow = await pool.query<{ readonly status: string }>(
        `SELECT status
         FROM opc.dispatch_attempt
         WHERE company_id = $1`,
        [companyA.companyId],
      );
      expect(vs2AttemptRow.rows[0]?.status).toBe('EFFECT_CONFIRMED');

      const vs2ReconcileCount = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.reconciliation WHERE company_id = $1',
        [companyA.companyId],
      );
      expect(vs2ReconcileCount.rows[0]?.cnt).toBe('1');

      const vs2UsageRow = await pool.query<{ readonly amount: string; readonly model_name: string | null }>(
        `SELECT amount::text, model_name
         FROM opc.usage_entry
         WHERE company_id = $1`,
        [companyA.companyId],
      );
      expect(vs2UsageRow.rows).toEqual([
        { amount: '1290', model_name: 'gpt-4o-mini-loopback' },
      ]);
    });
  });

  it('Crash-Recovery E2E: Checkpoint persistence + lease expiry + stale fencing epoch 1 rejection + resume under epoch 2 without duplicating confirmed action', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-e2e-crash-'));
      tempDirs.push(artifactDir);

      // 1. Bootstrap company via `opc init`
      const initRes = await runCli(
        [
          'init',
          '--name',
          'Crash Recovery Corp',
          '--founder-name',
          'Recovery Founder',
          '--cap-micro-usd',
          '5000000',
          '--max-agents',
          '5',
          '--max-requests',
          '3',
          '--max-queued',
          '10',
          '--max-wait-ms',
          '5000',
          '--idempotency-key',
          'e2e-crash-init',
        ],
        { pool },
      );
      expect(initRes.exitCode).toBe(0);
      const seeded = JSON.parse(initRes.stdout) as {
        companyId: CompanyId;
        founderPrincipalId: PrincipalId;
        founderToken: string | null;
      };
      const founderToken = seeded.founderToken!;
      const bus = new CommandBus(pool);

      const worker1Res = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'crash-w1',
        kind: 'agent',
        name: 'Crash-Worker-1',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });
      const worker2Res = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'crash-w2',
        kind: 'agent',
        name: 'Recovery-Worker-2',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });
      const reconcilerRes = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'crash-reconciler',
        kind: 'service',
        name: 'Crash-Service-Reconciler',
        permissions: ['action.reconcile', 'view.query'],
      });
      const verifierRes = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'crash-verifier',
        kind: 'human',
        name: 'Crash-Independent-Verifier',
        permissions: ['step.verify', 'task.transition', 'view.query'],
        issueApiToken: true,
      });
      const verifierToken = verifierRes.result.apiToken!;

      // 2. Start loopback SSE model server and Fastify server
      const sseServer = await startLoopbackSseModelServer((callIdx) => {
        if (callIdx === 0) {
          // Worker 1 iter 0: prepare non-approval action
          const payload = JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'webhook.send_once',
            businessKey: 'crash-bk-001',
            targetRef: 'https://partner.example.invalid/once',
            params: { payload: 'idempotent-once' },
            requiresApproval: false,
          });
          return {
            kind: 'stream',
            chunks: splitIntoChunks(payload, 2),
            promptTokens: 80,
            completionTokens: 20,
          };
        }
        if (callIdx === 1) {
          // Worker 1 iter 1: commit/handoff/confirm external side-effect once via tool
          const payload = JSON.stringify({
            type: 'call_tool',
            toolName: 'webhook.confirm_once',
            args: { businessKey: 'crash-bk-001' },
          });
          return {
            kind: 'stream',
            chunks: splitIntoChunks(payload, 2),
            promptTokens: 90,
            completionTokens: 20,
          };
        }
        if (callIdx === 2) {
          // Worker 1 iter 2: simulate worker/network crash mid-stream
          return {
            kind: 'drop_mid_stream',
            partialChunk: '{"type":"complete","outputText":"partial',
          };
        }
        if (callIdx === 3) {
          // Worker 2 iter 2 (resumed): model re-emits duplicate prepare_action -> AgentHarness MUST skip via completedActionKeys!
          const payload = JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'webhook.send_once',
            businessKey: 'crash-bk-001',
            targetRef: 'https://partner.example.invalid/once',
            params: { payload: 'idempotent-once' },
            requiresApproval: false,
          });
          return {
            kind: 'stream',
            chunks: splitIntoChunks(payload, 2),
            promptTokens: 100,
            completionTokens: 20,
          };
        }
        // Worker 2 iter 3: complete cleanly
        const payload = JSON.stringify({
          type: 'complete',
          outputText: 'Crash recovery finished cleanly',
          summary: 'Resumed from checkpoint without duplicating confirmed external action.',
        });
        return {
          kind: 'stream',
          chunks: splitIntoChunks(payload, 2),
          promptTokens: 110,
          completionTokens: 25,
        };
      });
      cleanupCallbacks.push(sseServer.close);

      const app = createOpcServer({ pool, bus });
      cleanupCallbacks.push(async () => {
        await app.close();
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      // 3. Create T2 task via HTTP and transition DRAFT -> READY
      const createTaskRes = await httpJson<{
        taskId: string;
        steps: Array<{ stepId: string }>;
      }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: founderToken,
        body: {
          title: 'Crash Recovery Idempotent Action Task',
          goal: 'Verify crash recovery without duplicate external dispatch',
          idempotencyKey: 'crash-create-task',
          steps: [
            {
              stepKey: 'send-once',
              title: 'Send idempotent external action and complete',
              executionTier: 'T2',
              input: { target: 'partner-once' },
            },
          ],
        },
      });
      expect(createTaskRes.status).toBe(201);
      const crashTaskId = toTaskId(createTaskRes.json.taskId);
      const crashStepId = toStepId(createTaskRes.json.steps[0]!.stepId);

      const readyRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${crashTaskId}/transition`,
        {
          method: 'POST',
          token: founderToken,
          body: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'crash-ready',
          },
        },
      );
      expect(readyRes.status).toBe(200);

      // 4. Configure gateway + harness for Worker 1
      const modelGateway = new HttpModelGateway({
        baseUrl: sseServer.baseUrl,
        defaultModel: 'gpt-4o-mini-loopback',
        pricingByModel: {
          'gpt-4o-mini-loopback': {
            inputMicroUsdPerMillion: 1_000_000n,
            outputMicroUsdPerMillion: 2_000_000n,
          },
        },
      });

      let sideEffectExecutionCount = 0;
      let worker1Claim: KernelClaimStepResult | undefined;
      let worker2Claim: KernelClaimStepResult | undefined;
      let staleWriteRejectedCode: string | null = null;

      const kernelPort = createKernelRuntimePort({
        bus,
        defaultReconcilerPrincipalId: reconcilerRes.result.principalId,
        onAfterClaim: async (claim) => {
          if (claim.fencingEpoch === 1) {
            worker1Claim = claim;
          } else if (claim.fencingEpoch === 2) {
            worker2Claim = claim;
            // Immediately verify stale Worker 1 write with fencingEpoch 1 fails with FENCING_EPOCH_STALE while Worker 2 is active!
            if (worker1Claim !== undefined) {
              try {
                await submitStepOutcome(bus, {
                  kind: 'checkpoint',
                  companyId: seeded.companyId,
                  actorPrincipalId: worker1Res.result.principalId,
                  taskId: worker1Claim.taskId,
                  stepId: worker1Claim.stepId,
                  runId: worker1Claim.runId,
                  leaseId: worker1Claim.leaseId,
                  fencingEpoch: 1,
                  idempotencyKey: 'crash-stale-worker1-cp',
                  payload: { staleAttempt: true },
                });
              } catch (err: unknown) {
                if (err instanceof OpcError) {
                  staleWriteRejectedCode = err.code;
                }
              }
            }
          }
        },
      });

      const mcpGateway = createExtendedMcpGateway(
        new Map([
          [
            'webhook.confirm_once',
            {
              descriptor: {
                name: 'webhook.confirm_once',
                description: 'Commits, hands off, executes, and confirms prepared action once.',
                riskTier: 'T2',
                idempotent: false,
                inputSchema: {
                  type: 'object',
                  required: ['businessKey'],
                  properties: {
                    businessKey: { type: 'string' },
                  },
                },
              },
              execute: async (rawArgs) => {
                const businessKeyArg = requireNonEmptyStringArg(rawArgs, 'businessKey');
                const activeClaim = kernelPort.getLatestClaim(crashStepId);
                if (activeClaim === undefined) {
                  throw new Error('No active claim found for crash step');
                }
                const intentRow = await pool.query<{ readonly id: string }>(
                  `SELECT id
                   FROM opc.action_intent
                   WHERE company_id = $1 AND capability_ref = 'webhook.send_once' AND business_key = $2`,
                  [seeded.companyId, businessKeyArg],
                );
                const actionIntentId = intentRow.rows[0]?.id;
                if (actionIntentId === undefined) {
                  throw new Error('Prepared action_intent not found');
                }
                const actorPrincipal =
                  activeClaim.fencingEpoch === 1
                    ? worker1Res.result.principalId
                    : worker2Res.result.principalId;

                const committed = await commitAction(bus, {
                  companyId: seeded.companyId,
                  actorPrincipalId: actorPrincipal,
                  idempotencyKey: `crash-commit-${businessKeyArg}`,
                  actionIntentId: toActionId(actionIntentId),
                  leaseId: activeClaim.leaseId,
                  fencingEpoch: activeClaim.fencingEpoch,
                });
                await markAttemptHandoff(bus, {
                  companyId: seeded.companyId,
                  actorPrincipalId: actorPrincipal,
                  idempotencyKey: `crash-handoff-${committed.result.dispatchAttemptId}`,
                  dispatchAttemptId: committed.result.dispatchAttemptId,
                  leaseId: activeClaim.leaseId,
                  fencingEpoch: activeClaim.fencingEpoch,
                });

                sideEffectExecutionCount += 1;

                const confirmed = await recordAttemptOutcome(bus, {
                  companyId: seeded.companyId,
                  actorPrincipalId: actorPrincipal,
                  idempotencyKey: `crash-confirm-${committed.result.dispatchAttemptId}`,
                  dispatchAttemptId: committed.result.dispatchAttemptId,
                  outcome: 'EFFECT_CONFIRMED',
                  leaseId: activeClaim.leaseId,
                  fencingEpoch: activeClaim.fencingEpoch,
                  providerAccount: 'webhook-sink:prod',
                  receiptKey: `once-rcpt-${businessKeyArg}-${sideEffectExecutionCount}`,
                  evidence: { deliveredOnce: true },
                });

                return {
                  dispatchAttemptId: committed.result.dispatchAttemptId,
                  attemptStatus: confirmed.result.attemptStatus,
                  intentStatus: confirmed.result.intentStatus,
                };
              },
            },
          ],
        ]),
      );

      const artifactStore = new LocalArtifactStore(artifactDir);
      const harness1 = new AgentHarness({
        kernel: kernelPort,
        modelGateway,
        mcpGateway,
        artifactStore,
        unattendedActionCapabilities: ['webhook.send_once'],
      });

      // 5. Worker 1 claims step (fencingEpoch 1), prepares+confirms action, saves PG checkpoints, then crashes mid-stream
      let worker1Error: unknown;
      try {
        await harness1.executeStep({
          companyId: seeded.companyId,
          actorPrincipalId: worker1Res.result.principalId,
          reconcilerPrincipalId: reconcilerRes.result.principalId,
          stepId: crashStepId,
          leaseTtlMs: 1_000,
          constitutionPolicy: 'Ensure idempotent crash-safe external execution.',
          goalAcceptance: 'Execute external webhook once and complete.',
          taskContract: 'Prepare, confirm action, and complete.',
          profileCandidates: E2E_PROFILES,
          allowedDataRegions: ['us-east-1'],
          requiredCapabilities: ['streaming', 'json_mode', 'tool_calls'],
          dataSensitivity: 'confidential',
          minQualityScore: 80,
          remainingBudgetMicroUsd: microUsd(500_000n),
        });
      } catch (err: unknown) {
        worker1Error = err;
      }

      expect(worker1Error).toBeInstanceOf(OpcError);
      expect((worker1Error as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
      expect(worker1Claim).toBeDefined();
      expect(worker1Claim!.fencingEpoch).toBe(1);
      expect(sideEffectExecutionCount).toBe(1);

      // Verify real PG checkpoint persisted via submitStepOutcome({ kind: 'checkpoint' })
      const cpView = await getLatestStepCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker1Res.result.principalId,
        stepId: crashStepId,
      });
      expect(cpView.result).not.toBeNull();
      const completedKeys = cpView.result!.payload['completedActionKeys'] as Record<
        string,
        unknown
      >;
      expect(Object.keys(completedKeys)).toContain('webhook.send_once:crash-bk-001');

      // Reconcile Worker 1's dropped LLM gateway ticket so no slot remains UNKNOWN
      const unknownTicketRes = await pool.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.agent_request_ticket
         WHERE company_id = $1 AND state = 'UNKNOWN'`,
        [seeded.companyId],
      );
      expect(unknownTicketRes.rows).toHaveLength(1);
      await releaseOrObserveTicket(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconcilerRes.result.principalId,
        idempotencyKey: 'crash-release-dropped-llm-ticket',
        ticketId: toTicketId(unknownTicketRes.rows[0]!.id),
        outcome: 'RELEASED',
        evidenceRef: 'crash-recovery:stream-dropped-before-done',
      });

      // 6. Wait for Worker 1's lease TTL to expire naturally against PG clock_timestamp()
      await waitForLeaseExpiredInPg(pool, worker1Claim!.leaseId);

      // 7. Fresh Worker 2 process/harness claims step under fencingEpoch 2, verifies stale Worker 1 rejected, and resumes cleanly from PG checkpoint
      const modelGateway2 = new HttpModelGateway({
        baseUrl: sseServer.baseUrl,
        defaultModel: 'gpt-4o-mini-loopback',
        pricingByModel: {
          'gpt-4o-mini-loopback': {
            inputMicroUsdPerMillion: 1_000_000n,
            outputMicroUsdPerMillion: 2_000_000n,
          },
        },
      });
      const artifactStore2 = new LocalArtifactStore(artifactDir);
      const harness2 = new AgentHarness({
        kernel: kernelPort,
        modelGateway: modelGateway2,
        mcpGateway,
        artifactStore: artifactStore2,
        unattendedActionCapabilities: ['webhook.send_once'],
      });

      const resumed = await harness2.executeStep({
        companyId: seeded.companyId,
        actorPrincipalId: worker2Res.result.principalId,
        reconcilerPrincipalId: reconcilerRes.result.principalId,
        stepId: crashStepId,
        leaseTtlMs: 10_000,
        constitutionPolicy: 'Ensure idempotent crash-safe external execution.',
        goalAcceptance: 'Execute external webhook once and complete.',
        taskContract: 'Prepare, confirm action, and complete.',
        profileCandidates: E2E_PROFILES,
        allowedDataRegions: ['us-east-1'],
        requiredCapabilities: ['streaming', 'json_mode', 'tool_calls'],
        dataSensitivity: 'confidential',
        minQualityScore: 80,
        remainingBudgetMicroUsd: microUsd(500_000n),
      });

      expect(worker2Claim).toBeDefined();
      expect(worker2Claim!.fencingEpoch).toBe(2);
      expect(staleWriteRejectedCode).toBe('FENCING_EPOCH_STALE');
      expect(resumed.status).toBe('SUBMITTED_FOR_VERIFICATION');

      // Assert ZERO duplicate side-effect execution and ZERO duplicate action_intent / dispatch_attempt!
      expect(sideEffectExecutionCount).toBe(1);

      const intentCountRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.action_intent WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(intentCountRes.rows[0]?.cnt).toBe('1');

      const attemptCountRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.dispatch_attempt WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(attemptCountRes.rows[0]?.cnt).toBe('1');

      if (resumed.status !== 'SUBMITTED_FOR_VERIFICATION') {
        throw new Error('Expected SUBMITTED_FOR_VERIFICATION');
      }
      const artBytes = await artifactStore.readVerified(resumed.storageRef, resumed.contentHash);
      expect(Buffer.from(artBytes).toString('utf8')).toBe('Crash recovery finished cleanly');

      // 8. Independent Verifier passes step & Task reaches COMPLETED
      const verifyRes = await httpJson<{ verdict: string; stepStatus: string }>(
        `${baseUrl}/api/steps/${crashStepId}/verify`,
        {
          method: 'POST',
          token: verifierToken,
          body: {
            verdict: 'PASS',
            evidenceRef: `artifact:${resumed.artifactId}`,
            idempotencyKey: 'crash-verify-pass',
          },
        },
      );
      expect(verifyRes.status).toBe(200);
      expect(verifyRes.json.stepStatus).toBe('SUCCEEDED');

      const overviewRes = await httpJson<{
        tasks: Array<{ taskId: string; status: string; version: number }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: founderToken,
      });
      const taskView = overviewRes.json.tasks.find((t) => t.taskId === crashTaskId)!;
      expect(taskView.status).toBe('VERIFYING');

      const completeRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${crashTaskId}/transition`,
        {
          method: 'POST',
          token: founderToken,
          body: {
            targetStatus: 'COMPLETED',
            expectedVersion: taskView.version,
            idempotencyKey: 'crash-complete-task',
          },
        },
      );
      expect(completeRes.status).toBe(200);
      expect(completeRes.json.status).toBe('COMPLETED');
    });
  });
});
