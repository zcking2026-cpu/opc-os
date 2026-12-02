import { createHash, randomUUID } from 'node:crypto';
import {
  resolveCanaryRuntimeTarget,
  type CanaryRuntimeTargetResolution,
} from '@opc/evolution';
import {
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  WebhookNotificationAdapter,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelMessage,
  type ModelStreamEvent,
  type NotificationEventKind,
} from '@opc/gateway';
import {
  CommandBus,
  ackEvents,
  claimStep,
  getLatestStepCheckpoint,
  markTicketHandoff,
  prepareAction,
  promoteQueuedTickets,
  readEvents,
  registerArtifact,
  releaseOrObserveTicket,
  releaseReservation,
  requestGatewaySlot,
  reserveBudget,
  settleUsage,
  submitStepOutcome,
  wakeDueWaits,
} from '@opc/kernel';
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
} from '@opc/runtime';
import {
  OpcError,
  companyId as toCompanyId,
  envelopeId as toEnvelopeId,
  microUsd,
  nonNegativeMicroUsd,
  principalId as toPrincipalId,
  stepId as toStepId,
  taskId as toTaskId,
  type CompanyId,
  type MicroUsd,
  type PrincipalId,
  type RunId,
} from '@opc/shared';
import type { Pool } from 'pg';

export const SYSTEM_WEBHOOK_OUTBOX_PURPOSE = 'system.webhook_outbox';
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_STEPS_PER_TICK = 4;
const MAX_VERIFIED_ARTIFACT_CONTEXT_CHARS = 32_768;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const MAX_RETRY_FEEDBACK_EXCERPT_BYTES = 4_096;
const MAX_UPSTREAM_HANDOFF_EXCERPT_BYTES = 3_072;
const MAX_UPSTREAM_HANDOFF_STEPS = 3;
const MAX_MCP_TOOL_CATALOG_ITEMS = 25;
const MAX_MCP_TOOL_DESCRIPTION_CHARS = 120;
const EXTERNAL_PLATFORM_BROWSER_SAFETY_RULE =
  'If you use a browser tool and encounter a login screen, QR code, 2FA prompt, CAPTCHA, or anti-bot challenge, ' +
  'NEVER attempt to bypass CAPTCHA or guess credentials — stop immediately and either call prepare_action (requiresApproval=true) ' +
  'or complete with a clear summary asking the Founder to log in via the managed browser window. ' +
  'Before publishing public posts or modifying live external account settings, use prepare_action with requiresApproval=true.';

interface RawStepResultExcerptRow {
  readonly producer_principal_id: string;
  readonly output_json: unknown;
  readonly verification_notes: string | null;
  readonly artifact_id: string | null;
  readonly av_producer_principal_id: string | null;
  readonly av_storage_ref: string | null;
  readonly av_content_hash: string | null;
}

function isCanonicalArtifactStorageRef(storageRef: string, contentHash: string): boolean {
  if (!SHA256_HEX_REGEX.test(contentHash)) {
    return false;
  }
  return storageRef === `blobs/${contentHash.slice(0, 2)}/${contentHash}`;
}

function decodeBoundedUtf8(
  bytes: Uint8Array,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const truncated = bytes.byteLength > maxBytes;
  const slice = truncated ? bytes.subarray(0, maxBytes) : bytes;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  return {
    text: decoder.decode(slice),
    truncated,
  };
}

function extractStepSummary(outputJson: unknown): string | null {
  if (typeof outputJson !== 'object' || outputJson === null || Array.isArray(outputJson)) {
    return null;
  }
  const rec = outputJson as Record<string, unknown>;
  if (typeof rec['summary'] === 'string' && rec['summary'].trim().length > 0) {
    return rec['summary'].trim();
  }
  if (typeof rec['message'] === 'string' && rec['message'].trim().length > 0) {
    return rec['message'].trim();
  }
  return null;
}

function extractStepOutputText(outputJson: unknown): string | null {
  if (typeof outputJson !== 'object' || outputJson === null || Array.isArray(outputJson)) {
    return null;
  }
  const rec = outputJson as Record<string, unknown>;
  if (typeof rec['outputText'] === 'string' && rec['outputText'].trim().length > 0) {
    return rec['outputText'].trim();
  }
  return null;
}

async function readBoundedStepResultExcerpt(
  artifactStore: LocalArtifactStore | undefined,
  row: RawStepResultExcerptRow,
  maxBytes: number,
): Promise<{ readonly text: string; readonly truncated: boolean } | null> {
  if (
    artifactStore !== undefined &&
    row.artifact_id !== null &&
    row.av_storage_ref !== null &&
    row.av_content_hash !== null &&
    row.av_producer_principal_id !== null &&
    row.av_producer_principal_id === row.producer_principal_id &&
    isCanonicalArtifactStorageRef(row.av_storage_ref, row.av_content_hash)
  ) {
    try {
      const bytes = await artifactStore.readVerified(row.av_storage_ref, row.av_content_hash);
      const decoded = decodeBoundedUtf8(bytes, maxBytes);
      const trimmed = decoded.text.trim();
      if (trimmed.length > 0) {
        return { text: trimmed, truncated: decoded.truncated };
      }
    } catch {
      // Fall back to output_json text if artifact blob cannot be verified/read.
    }
  }

  const fallbackText = extractStepOutputText(row.output_json) ?? extractStepSummary(row.output_json);
  if (fallbackText === null) {
    return null;
  }
  const decoded = decodeBoundedUtf8(Buffer.from(fallbackText, 'utf8'), maxBytes);
  const trimmed = decoded.text.trim();
  return trimmed.length > 0 ? { text: trimmed, truncated: decoded.truncated } : null;
}

function buildMcpToolCatalogBlock(tools: readonly McpToolDescriptor[]): string | null {
  if (tools.length === 0) {
    return null;
  }

  const prioritized = [...tools].sort((a, b) => {
    const aExternal = a.name.startsWith('mcp.') ? 0 : 1;
    const bExternal = b.name.startsWith('mcp.') ? 0 : 1;
    if (aExternal !== bExternal) {
      return aExternal - bExternal;
    }
    return a.name.localeCompare(b.name);
  });

  const selected = prioritized.slice(0, MAX_MCP_TOOL_CATALOG_ITEMS);
  const lines: string[] = [
    '[AVAILABLE_MCP_TOOLS]',
    'Callable tools for {"type":"call_tool","toolName":"<name>","args":{...}}:',
  ];

  for (const tool of selected) {
    const compactDesc = tool.description.replace(/\s+/g, ' ').trim();
    const desc =
      compactDesc.length > MAX_MCP_TOOL_DESCRIPTION_CHARS
        ? `${compactDesc.slice(0, MAX_MCP_TOOL_DESCRIPTION_CHARS - 1)}…`
        : compactDesc;
    const rawProps = tool.inputSchema['properties'];
    const propKeys =
      typeof rawProps === 'object' && rawProps !== null && !Array.isArray(rawProps)
        ? Object.keys(rawProps).slice(0, 12)
        : [];
    const argsPart = propKeys.length > 0 ? ` | args={${propKeys.join(', ')}}` : '';
    lines.push(`- ${tool.name} [${tool.riskTier}${argsPart}]: ${desc}`);
  }

  if (tools.length > selected.length) {
    lines.push(`... (${tools.length - selected.length} additional tools omitted)`);
  }

  lines.push(`EXTERNAL PLATFORM & BROWSER SAFETY RULE: ${EXTERNAL_PLATFORM_BROWSER_SAFETY_RULE}`);
  return lines.join('\n');
}

interface VerifiedReleaseExecutionBinding {
  readonly selectedTarget: 'CANDIDATE' | 'BASELINE';
  readonly scopeRef: string;
  readonly rolloutId: string | null;
  readonly workerEpoch: number | null;
  readonly proposalId: string | null;
  readonly executedReleaseHash: string | null;
  readonly executedArtifactRef: string | null;
  readonly executedArtifactSha256: string | null;
  readonly verifiedArtifactContent: string | null;
}

function sha256BytesHex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildControlledReleaseDirective(binding: VerifiedReleaseExecutionBinding): string {
  const headerLines = [
    '[CONTROLLED_RELEASE_EXECUTION_BINDING]',
    `target=${binding.selectedTarget}`,
    `scopeRef=${binding.scopeRef}`,
    `executedReleaseHash=${binding.executedReleaseHash ?? 'none'}`,
    `executedArtifactRef=${binding.executedArtifactRef ?? 'none'}`,
    `executedArtifactSha256=${binding.executedArtifactSha256 ?? 'none'}`,
  ];
  if (binding.verifiedArtifactContent === null) {
    return headerLines.join('\n');
  }
  const excerpt =
    binding.verifiedArtifactContent.length > MAX_VERIFIED_ARTIFACT_CONTEXT_CHARS
      ? binding.verifiedArtifactContent.slice(0, MAX_VERIFIED_ARTIFACT_CONTEXT_CHARS)
      : binding.verifiedArtifactContent;
  return [
    ...headerLines,
    `--- BEGIN VERIFIED RELEASE ARTIFACT (${binding.verifiedArtifactContent.length} chars) ---`,
    excerpt,
    '--- END VERIFIED RELEASE ARTIFACT ---',
  ].join('\n');
}

async function verifyBoundArtifactInStore(
  artifactStore: LocalArtifactStore,
  artifactRef: string,
  expectedSha256: string,
): Promise<Uint8Array> {
  const bytes = await artifactStore.readVerified(artifactRef, expectedSha256);
  const actualSha = sha256BytesHex(bytes);
  if (actualSha !== expectedSha256.toLowerCase()) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Release artifact SHA-256 mismatch against attested hash (tampering detected)',
      {
        artifactRef,
        expectedSha256,
        actualSha256: actualSha,
      },
    );
  }
  return bytes;
}

function buildBindingGatewayMetadata(binding: VerifiedReleaseExecutionBinding): Record<string, string> {
  return {
    canaryTarget: binding.selectedTarget,
    scopeRef: binding.scopeRef,
    ...(binding.executedReleaseHash !== null
      ? { executedReleaseHash: binding.executedReleaseHash }
      : {}),
    ...(binding.executedArtifactRef !== null
      ? { executedArtifactRef: binding.executedArtifactRef }
      : {}),
    ...(binding.executedArtifactSha256 !== null
      ? { executedArtifactSha256: binding.executedArtifactSha256 }
      : {}),
    ...(binding.rolloutId !== null ? { canaryRolloutId: binding.rolloutId } : {}),
    ...(binding.workerEpoch !== null ? { canaryWorkerEpoch: String(binding.workerEpoch) } : {}),
    ...(binding.proposalId !== null ? { canaryProposalId: binding.proposalId } : {}),
  };
}

function createArtifactBoundModelGateway(
  delegate: ModelGatewayPort,
  artifactStore: LocalArtifactStore,
  binding: VerifiedReleaseExecutionBinding,
): ModelGatewayPort {
  const bindingMetadata = buildBindingGatewayMetadata(binding);
  const directive = buildControlledReleaseDirective(binding);

  return {
    describe: () => delegate.describe(),
    async *invokeStream(
      req: ModelInvokeRequest,
      signal?: AbortSignal,
    ): AsyncIterable<ModelStreamEvent> {
      if (binding.executedArtifactRef !== null && binding.executedArtifactSha256 !== null) {
        await verifyBoundArtifactInStore(
          artifactStore,
          binding.executedArtifactRef,
          binding.executedArtifactSha256,
        );
      }

      const messagesWithReleaseBinding: ModelMessage[] =
        req.messages.length > 0 && req.messages[0]!.role === 'system'
          ? [
              {
                ...req.messages[0]!,
                content: `${directive}\n\n${req.messages[0]!.content}`,
              },
              ...req.messages.slice(1),
            ]
          : [{ role: 'system', content: directive }, ...req.messages];

      const boundReq: ModelInvokeRequest = {
        ...req,
        messages: messagesWithReleaseBinding,
        metadata: {
          ...(req.metadata ?? {}),
          ...bindingMetadata,
        },
      };

      for await (const event of delegate.invokeStream(boundReq, signal)) {
        yield event;
      }
    },
  };
}

function createArtifactBoundMcpGateway(
  delegate: McpGatewayPort,
  artifactStore: LocalArtifactStore,
  binding: VerifiedReleaseExecutionBinding,
): McpGatewayPort {
  const bindingMetadata = buildBindingGatewayMetadata(binding);

  return {
    listTools: () => delegate.listTools(),
    callTool: async (
      req: McpToolCallRequest,
      signal?: AbortSignal,
    ): Promise<McpToolCallResult> => {
      if (binding.executedArtifactRef !== null && binding.executedArtifactSha256 !== null) {
        await verifyBoundArtifactInStore(
          artifactStore,
          binding.executedArtifactRef,
          binding.executedArtifactSha256,
        );
      }
      return await delegate.callTool(
        {
          ...req,
          metadata: {
            ...(req.metadata ?? {}),
            ...bindingMetadata,
          },
        },
        signal,
      );
    },
  };
}

/**
 * Production hexagonal bridge mapping `@opc/runtime`'s narrow `RuntimeKernelPort`
 * onto `@opc/kernel`'s PostgreSQL-backed `CommandBus` services.
 */
export function createKernelRuntimePort(deps: {
  readonly bus: CommandBus;
  readonly defaultReconcilerPrincipalId?: PrincipalId;
  readonly canaryContext?: {
    readonly rolloutId?: string | null;
    readonly workerEpoch?: number | null;
    readonly executedReleaseHash?: string | null;
    readonly executedArtifactRef?: string | null;
    readonly canaryProposalId?: string | null;
  };
}): RuntimeKernelPort {
  return {
    async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
      const ctx = deps.canaryContext;
      const hasCanaryFencing =
        ctx?.rolloutId !== undefined &&
        ctx.rolloutId !== null &&
        ctx.workerEpoch !== undefined &&
        ctx.workerEpoch !== null;
      const execResult = await claimStep(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: input.stepId,
        idempotencyKey: input.idempotencyKey,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
        ...(hasCanaryFencing
          ? {
              canaryRolloutId: ctx.rolloutId!,
              canaryWorkerEpoch: ctx.workerEpoch!,
            }
          : {}),
        ...(ctx?.executedReleaseHash !== undefined
          ? { executedReleaseHash: ctx.executedReleaseHash }
          : {}),
        ...(ctx?.executedArtifactRef !== undefined
          ? { executedArtifactRef: ctx.executedArtifactRef }
          : {}),
        ...(ctx?.canaryProposalId !== undefined
          ? { canaryProposalId: ctx.canaryProposalId }
          : {}),
      });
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
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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
      if (actorPrincipalId === undefined) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'releaseOrObserveTicket requires actorPrincipalId or defaultReconcilerPrincipalId',
        );
      }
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

export interface BackgroundRuntimeOptions {
  readonly enabled?: boolean;
  readonly autoStart?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxStepsPerTick?: number;
  readonly allowedDataRegions?: readonly string[];
  readonly profileCandidates?: readonly ExecutionProfileCandidate[];
  readonly webhookSubscriptionPurpose?: string;
  readonly canaryModelGateway?: ModelGatewayPort;
  readonly onCanaryRouteResolved?: (
    resolution: CanaryRuntimeTargetResolution,
    stepId: string,
  ) => void;
}

export interface OpcServerBackgroundRuntimeDeps {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly artifactStore?: LocalArtifactStore;
  readonly modelGateway?: ModelGatewayPort;
  readonly mcpGateway?: McpGatewayPort;
  readonly notifier?: WebhookNotificationAdapter;
  readonly options?: BackgroundRuntimeOptions;
}

export interface BackgroundTickSummary {
  readonly wokenWaits: number;
  readonly expiredWaits: number;
  readonly promotedTickets: number;
  readonly deliveredWebhooks: number;
  readonly executedSteps: number;
  readonly errors: readonly string[];
}

interface RawReadyStepCandidate {
  readonly company_id: string;
  readonly task_id: string;
  readonly task_title: string;
  readonly task_goal: string;
  readonly task_acceptance_criteria: unknown;
  readonly task_business_scope: string | null;
  readonly step_id: string;
  readonly step_key: string;
  readonly step_title: string;
  readonly step_capability_ref: string | null;
  readonly execution_tier: string;
  readonly assigned_principal_id: string | null;
  readonly step_envelope_id: string | null;
  readonly task_envelope_id: string | null;
}

function formatGoalAcceptance(
  taskGoal: string,
  taskTitle: string,
  rawAcceptanceCriteria: unknown,
): string {
  const baseGoal = taskGoal || taskTitle;
  if (!Array.isArray(rawAcceptanceCriteria)) {
    return baseGoal;
  }
  const criteria = rawAcceptanceCriteria
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (criteria.length === 0) {
    return baseGoal;
  }
  const formattedCriteria = criteria.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
  const section = `Acceptance Criteria:\n${formattedCriteria}`;
  return baseGoal.length > 0 ? `${baseGoal}\n\n${section}` : section;
}

interface RawWebhookSubscriptionRow {
  readonly company_id: string;
  readonly id: string;
  readonly principal_id: string;
  readonly generation: string | number;
  readonly scope_ref: string;
}

function mapOutboxEventToNotificationKind(
  eventType: string,
  payload: Record<string, unknown>,
): NotificationEventKind {
  if (eventType === 'company.stopped') {
    return 'company_stopped';
  }
  if (eventType === 'budget.frozen' || eventType === 'budget.overspent') {
    return 'budget_frozen';
  }
  if (eventType === 'action.prepared' && payload['requiresApproval'] === true) {
    return 'approval_requested';
  }
  return 'alert_summary';
}

function buildUnavailableModelGateway(): ModelGatewayPort {
  return {
    describe: () => ({
      providerId: 'unconfigured',
      modelId: 'none',
      supportsStreaming: false,
      supportsToolCalls: false,
      supportsJsonMode: false,
      maxContextTokens: 0,
      maxOutputTokens: 0,
    }),
    async *invokeStream() {
      throw new OpcError(
        'VALIDATION_ERROR',
        'No ModelGatewayPort configured for non-T0 background step execution (set OPC_MODEL_BASE_URL)',
      );
    },
  };
}

/**
 * Production monolith background runtime owned by `apps/server`:
 * - Durable wait waker (`wakeDueWaits`)
 * - Fair gateway queue promoter (`promoteQueuedTickets`)
 * - Durable outbox webhook consumer (`opc.event_subscription` -> `readEvents` -> HTTP 2xx -> `ackEvents`)
 * - Bounded checkpoint-resumable `AgentHarness` worker for `READY` steps.
 */
export class OpcServerBackgroundRuntime {
  readonly #pool: Pool;
  readonly #bus: CommandBus;
  readonly #artifactStore: LocalArtifactStore | undefined;
  readonly #modelGateway: ModelGatewayPort | undefined;
  readonly #canaryModelGateway: ModelGatewayPort | undefined;
  readonly #onCanaryRouteResolved:
    | ((resolution: CanaryRuntimeTargetResolution, stepId: string) => void)
    | undefined;
  readonly #mcpGateway: McpGatewayPort;
  readonly #notifier: WebhookNotificationAdapter | undefined;
  readonly #pollIntervalMs: number;
  readonly #maxStepsPerTick: number;
  readonly #allowedDataRegions: readonly string[];
  readonly #customProfiles: readonly ExecutionProfileCandidate[] | undefined;
  readonly #webhookPurpose: string;

  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlightTick: Promise<BackgroundTickSummary> | null = null;
  #stopped = false;
  #hasContinuityPlanTable: boolean | null = null;
  #hasCanaryRolloutTable: boolean | null = null;
  readonly #activeStepIds = new Set<string>();

  constructor(deps: OpcServerBackgroundRuntimeDeps) {
    this.#pool = deps.pool;
    this.#bus = deps.bus;
    this.#artifactStore = deps.artifactStore;
    this.#modelGateway = deps.modelGateway;
    this.#canaryModelGateway = deps.options?.canaryModelGateway;
    this.#onCanaryRouteResolved = deps.options?.onCanaryRouteResolved;
    this.#mcpGateway = deps.mcpGateway ?? new ManagedMcpGateway();
    this.#notifier = deps.notifier;
    const poll = deps.options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#pollIntervalMs = Number.isInteger(poll) && poll > 0 ? poll : DEFAULT_POLL_INTERVAL_MS;
    const maxSteps = deps.options?.maxStepsPerTick ?? DEFAULT_MAX_STEPS_PER_TICK;
    this.#maxStepsPerTick = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : DEFAULT_MAX_STEPS_PER_TICK;
    this.#allowedDataRegions = deps.options?.allowedDataRegions ?? ['us-east-1', 'local'];
    this.#customProfiles = deps.options?.profileCandidates;
    this.#webhookPurpose =
      deps.options?.webhookSubscriptionPurpose?.trim() || SYSTEM_WEBHOOK_OUTBOX_PURPOSE;
  }

  get running(): boolean {
    return this.#timer !== null;
  }

  start(): void {
    if (this.#timer !== null) {
      return;
    }
    this.#stopped = false;
    const timer = setInterval(() => {
      void this.tick();
    }, this.#pollIntervalMs);
    timer.unref();
    this.#timer = timer;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#inFlightTick !== null) {
      await this.#inFlightTick.catch(() => undefined);
    }
  }

  async tick(): Promise<BackgroundTickSummary> {
    if (this.#inFlightTick !== null) {
      return await this.#inFlightTick;
    }
    const run = this.#executeTick().finally(() => {
      this.#inFlightTick = null;
    });
    this.#inFlightTick = run;
    return await run;
  }

  async #checkContinuityPlanTable(): Promise<boolean> {
    if (this.#hasContinuityPlanTable !== null) {
      return this.#hasContinuityPlanTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
    );
    this.#hasContinuityPlanTable = res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasContinuityPlanTable;
  }

  async #checkCanaryRolloutTable(): Promise<boolean> {
    if (this.#hasCanaryRolloutTable !== null) {
      return this.#hasCanaryRolloutTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.canary_rollout_state')::text AS exists`,
    );
    this.#hasCanaryRolloutTable = res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasCanaryRolloutTable;
  }

  #computeTierMinBudgets(): Readonly<Record<'T1' | 'T2' | 'T3' | 'T4' | 'T5', bigint | null>> {
    const profiles = this.#buildProfileCandidates();
    const allowedRegionSet = new Set(this.#allowedDataRegions);
    const tiers = ['T1', 'T2', 'T3', 'T4', 'T5'] as const;
    const result: Record<'T1' | 'T2' | 'T3' | 'T4' | 'T5', bigint | null> = {
      T1: null,
      T2: null,
      T3: null,
      T4: null,
      T5: null,
    };
    for (const tier of tiers) {
      let minCost: bigint | null = null;
      for (const p of profiles) {
        if (
          p.modelId !== null &&
          p.supportedTiers.includes(tier) &&
          p.qualityScore >= 70 &&
          p.maxSensitivity !== 'public' &&
          p.dataRegions.some((r) => allowedRegionSet.has(r))
        ) {
          const c =
            BigInt(p.expectedModelCostMicroUsd) + BigInt(p.expectedToolCostMicroUsd ?? 0n);
          const normalized = c > 0n ? c : 1n;
          if (minCost === null || normalized < minCost) {
            minCost = normalized;
          }
        }
      }
      result[tier] = minCost;
    }
    return result;
  }

  #minBudgetForTier(tier: string): bigint | null {
    const map = this.#computeTierMinBudgets();
    if (tier === 'T1' || tier === 'T2' || tier === 'T3' || tier === 'T4' || tier === 'T5') {
      return map[tier];
    }
    return null;
  }

  async #getAlreadySettledStepCost(cid: CompanyId, stepId: string): Promise<bigint> {
    const res = await this.#pool.query<{ readonly settled_sum: string | number | bigint }>(
      `SELECT COALESCE(SUM(amount), 0) AS settled_sum
       FROM opc.usage_entry
       WHERE company_id = $1
         AND step_id = $2
         AND (bill_line LIKE 'bg:%' OR bill_line LIKE 'bg-tool:%')`,
      [cid, stepId],
    );
    return BigInt(res.rows[0]?.settled_sum ?? 0);
  }

  /**
   * Releases orphaned background-runtime `HELD` budget reservations left behind by
   * a worker crash after `reserveBudget` (or after partial gateway settlement) once
   * the step holds no live unexpired, non-fenced lease. Never reads untrusted agent outputs.
   */
  async #releaseOrphanedBackgroundReservations(errors: string[]): Promise<void> {
    try {
      const orphanedRes = await this.#pool.query<{
        readonly company_id: string;
        readonly reservation_id: string;
        readonly step_id: string;
        readonly actor_principal_id: string;
      }>(
        `SELECT
           r.company_id,
           r.id AS reservation_id,
           r.step_id,
           cr.principal_id AS actor_principal_id
         FROM opc.reservation r
         JOIN opc.company_guard cg ON cg.company_id = r.company_id
         JOIN opc.command_receipt cr
           ON cr.company_id = r.company_id
          AND cr.operation = 'RouteOrgRequest'
          AND cr.status = 'SUCCEEDED'
          AND cr.idempotency_key LIKE 'bg-reserve:' || r.step_id::text || ':%'
          AND cr.result_json->>'reservationId' = r.id::text
         WHERE r.status = 'HELD'
           AND r.step_id IS NOT NULL
           AND r.risk = 0
           AND r.held > 0
           AND NOT EXISTS (
             SELECT 1
             FROM opc.lease l
             WHERE l.company_id = r.company_id
               AND l.step_id = r.step_id
               AND l.active = true
               AND l.revoked = false
               AND l.expires_at > clock_timestamp()
               AND l.stop_epoch = cg.stop_epoch
               AND l.recovery_epoch = cg.recovery_epoch
           )
         ORDER BY r.created_at ASC
         LIMIT 25`,
      );

      for (const row of orphanedRes.rows) {
        if (this.#stopped) {
          break;
        }
        if (this.#activeStepIds.has(row.step_id)) {
          continue;
        }
        try {
          const cid = toCompanyId(row.company_id);
          let actorId: PrincipalId | null = toPrincipalId(row.actor_principal_id);
          const actorActiveRes = await this.#pool.query<{ readonly id: string }>(
            `SELECT p.id
             FROM opc.principal p
             JOIN opc.grant_record g
               ON g.company_id = p.company_id
              AND g.principal_id = p.id
              AND g.revoked_at IS NULL
              AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
             WHERE p.company_id = $1
               AND p.id = $2
               AND p.active = true
               AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
               AND g.permission = 'org.request.route'
             LIMIT 1`,
            [cid, actorId],
          );
          if (actorActiveRes.rows[0] === undefined) {
            const fallbackActorRes = await this.#pool.query<{ readonly id: string }>(
              `SELECT p.id
               FROM opc.principal p
               JOIN opc.grant_record g
                 ON g.company_id = p.company_id
                AND g.principal_id = p.id
                AND g.revoked_at IS NULL
                AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
               WHERE p.company_id = $1
                 AND p.active = true
                 AND p.kind IN ('human', 'service')
                 AND g.permission = 'org.request.route'
               ORDER BY p.created_at ASC
               LIMIT 1`,
              [cid],
            );
            actorId =
              fallbackActorRes.rows[0] !== undefined
                ? toPrincipalId(fallbackActorRes.rows[0].id)
                : null;
          }
          if (actorId === null) {
            continue;
          }

          await releaseReservation(this.#bus, {
            companyId: cid,
            actorPrincipalId: actorId,
            idempotencyKey: `bg-orphan-release:${row.reservation_id}`,
            reservationId: row.reservation_id,
          });
        } catch (err: unknown) {
          errors.push(
            `orphanReservation(${row.reservation_id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err: unknown) {
      errors.push(
        `orphan_reservation_scan: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async #executeTick(): Promise<BackgroundTickSummary> {
    const errors: string[] = [];
    let wokenWaits = 0;
    let expiredWaits = 0;
    let promotedTickets = 0;
    let deliveredWebhooks = 0;
    let executedSteps = 0;

    // 0. Release any orphaned background-runtime HELD reservations from prior crashes
    await this.#releaseOrphanedBackgroundReservations(errors);

    const hasContinuityTable = await this.#checkContinuityPlanTable();

    // 1. Durable waits (TIMER + EVENT) across active non-stopped companies
    try {
      const waitCompaniesRes = await this.#pool.query<{ readonly company_id: string }>(
        `SELECT DISTINCT wr.company_id
         FROM opc.wait_registration wr
         JOIN opc.company_guard cg ON cg.company_id = wr.company_id
         WHERE wr.state = 'PENDING'
           AND cg.stopped = false`,
      );
      for (const row of waitCompaniesRes.rows) {
        if (this.#stopped) {
          break;
        }
        try {
          const wakeRes = await wakeDueWaits(this.#pool, toCompanyId(row.company_id));
          wokenWaits += wakeRes.wokenCount;
          expiredWaits += wakeRes.expiredCount;
        } catch (err: unknown) {
          errors.push(`wakeDueWaits(${row.company_id}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err: unknown) {
      errors.push(`wait_scan: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. Fair gateway queue promotion + stale reservation expiry
    try {
      const continuityQueueClause = hasContinuityTable
        ? `AND NOT EXISTS (
             SELECT 1
             FROM opc.provider_continuity_plan pcp
             WHERE pcp.company_id = t.company_id
               AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
           )`
        : '';
      const queueCompaniesRes = await this.#pool.query<{ readonly company_id: string }>(
        `SELECT DISTINCT t.company_id
         FROM opc.agent_request_ticket t
         JOIN opc.company_guard cg ON cg.company_id = t.company_id
         WHERE cg.stopped = false
           ${continuityQueueClause}
           AND (
             t.state = 'QUEUED'
             OR (t.state = 'RESERVED' AND t.dispatch_expires_at IS NOT NULL AND t.dispatch_expires_at <= clock_timestamp())
           )`,
      );
      for (const row of queueCompaniesRes.rows) {
        if (this.#stopped) {
          break;
        }
        try {
          const promoRes = await promoteQueuedTickets(this.#pool, toCompanyId(row.company_id));
          promotedTickets += promoRes.promotedCount;
        } catch (err: unknown) {
          errors.push(`promoteQueuedTickets(${row.company_id}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err: unknown) {
      errors.push(`queue_scan: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. Durable outbox webhook consumer (at-least-once: ackEvents strictly AFTER HTTP 2xx)
    if (this.#notifier !== undefined && !this.#stopped) {
      try {
        const subsRes = await this.#pool.query<RawWebhookSubscriptionRow>(
          `SELECT company_id, id, principal_id, generation, scope_ref
           FROM opc.event_subscription
           WHERE status = 'ACTIVE'
             AND purpose = $1`,
          [this.#webhookPurpose],
        );

        for (const sub of subsRes.rows) {
          if (this.#stopped) {
            break;
          }
          try {
            const cid = toCompanyId(sub.company_id);
            const actorPid = toPrincipalId(sub.principal_id);
            const generation =
              typeof sub.generation === 'number'
                ? sub.generation
                : Number.parseInt(sub.generation, 10);

            const batch = await readEvents(this.#bus, {
              companyId: cid,
              actorPrincipalId: actorPid,
              subscriptionId: sub.id,
              generation,
              limit: 50,
            });

            for (const ev of batch.result.events) {
              if (this.#stopped) {
                break;
              }

              const receipt = await this.#notifier.notify({
                eventId: ev.eventId,
                eventKind: mapOutboxEventToNotificationKind(ev.eventType, ev.payload),
                companyId: cid,
                title: `OPC Event: ${ev.eventType}`,
                summary: `${ev.aggregateType}${ev.aggregateId !== null ? `:${ev.aggregateId}` : ''} seq=${ev.streamSequence}`,
                details: {
                  eventId: ev.eventId,
                  eventType: ev.eventType,
                  streamSequence: ev.streamSequence,
                  payload: ev.payload,
                },
                occurredAt: ev.createdAtIso,
              });

              if (!receipt.delivered) {
                errors.push(
                  `webhook(${sub.id}, seq=${ev.streamSequence}): ${receipt.error ?? 'delivery failed'}`,
                );
                // Do NOT advance acked_seq so unacked event retries cleanly after transient error or restart.
                break;
              }

              await ackEvents(this.#bus, {
                companyId: cid,
                actorPrincipalId: actorPid,
                subscriptionId: sub.id,
                generation,
                ackedSeq: ev.streamSequence,
              });
              deliveredWebhooks += 1;
            }
          } catch (err: unknown) {
            errors.push(`outbox_webhook(${sub.id}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err: unknown) {
        errors.push(`outbox_scan: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 4. Ready step execution worker via AgentHarness
    if (this.#artifactStore !== undefined && !this.#stopped) {
      try {
        const tierMinBudgets = this.#computeTierMinBudgets();
        const tierThresholdExpr = `(CASE s.execution_tier
          WHEN 'T1' THEN $3::bigint
          WHEN 'T2' THEN $4::bigint
          WHEN 'T3' THEN $5::bigint
          WHEN 'T4' THEN $6::bigint
          WHEN 'T5' THEN $7::bigint
          ELSE NULL
        END)`;
        const continuityStepClause = hasContinuityTable
          ? `AND NOT EXISTS (
               SELECT 1
               FROM opc.provider_continuity_plan pcp
               WHERE pcp.company_id = s.company_id
                 AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
             )
             AND (
               NOT EXISTS (
                 SELECT 1
                 FROM opc.provider_continuity_plan pcp_core
                 WHERE pcp_core.company_id = s.company_id
                   AND pcp_core.degradation_tier = 'CORE_ONLY'
               )
               OR t.priority >= 50
             )`
          : '';
        const stepsRes = await this.#pool.query<RawReadyStepCandidate>(
          `SELECT
             s.company_id,
             s.task_id,
             t.title AS task_title,
             t.goal AS task_goal,
             t.acceptance_criteria AS task_acceptance_criteria,
             t.business_scope AS task_business_scope,
             s.id AS step_id,
             s.step_key,
             s.title AS step_title,
             s.capability_ref AS step_capability_ref,
             s.execution_tier,
             s.assigned_principal_id,
             s.envelope_id AS step_envelope_id,
             t.envelope_id AS task_envelope_id
           FROM opc.step s
           JOIN opc.task t ON t.company_id = s.company_id AND t.id = s.task_id
           JOIN opc.company_guard cg ON cg.company_id = s.company_id
           WHERE (
               s.status IN ('READY', 'READY_TO_RESUME', 'RETRY_READY')
               OR (
                 s.status IN ('LEASED', 'RUNNING')
                 AND NOT EXISTS (
                   SELECT 1
                   FROM opc.lease l_live
                   WHERE l_live.company_id = s.company_id
                     AND l_live.step_id = s.id
                     AND l_live.active = true
                     AND l_live.revoked = false
                     AND l_live.expires_at > clock_timestamp()
                     AND l_live.stop_epoch = cg.stop_epoch
                     AND l_live.recovery_epoch = cg.recovery_epoch
                 )
                 AND (
                   s.retry_count < s.max_retries
                   OR EXISTS (
                     SELECT 1
                     FROM opc.lease l_fenced
                     WHERE l_fenced.company_id = s.company_id
                       AND l_fenced.step_id = s.id
                       AND l_fenced.active = true
                       AND (
                         l_fenced.stop_epoch <> cg.stop_epoch
                         OR l_fenced.recovery_epoch <> cg.recovery_epoch
                       )
                   )
                 )
               )
             )
             AND t.status IN ('READY', 'ACTIVE')
             AND cg.stopped = false
             ${continuityStepClause}
             AND NOT EXISTS (
               SELECT 1
               FROM opc.lease l
               WHERE l.company_id = s.company_id
                 AND l.step_id = s.id
                 AND l.active = true
                 AND l.revoked = false
                 AND l.expires_at > clock_timestamp()
                 AND l.stop_epoch = cg.stop_epoch
                 AND l.recovery_epoch = cg.recovery_epoch
             )
             AND NOT EXISTS (
               SELECT 1
               FROM opc.step_dependency sd
               JOIN opc.step dep
                 ON dep.company_id = sd.company_id
                AND dep.id = sd.depends_on_step_id
               WHERE sd.company_id = s.company_id
                 AND sd.step_id = s.id
                 AND dep.status <> 'SUCCEEDED'
             )
             AND (
               s.execution_tier = 'T0'
               OR (
                 $2::boolean = true
                 AND ${tierThresholdExpr} IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                   FROM opc.principal p_settle
                   JOIN opc.grant_record g_settle
                     ON g_settle.company_id = p_settle.company_id
                    AND g_settle.principal_id = p_settle.id
                    AND g_settle.revoked_at IS NULL
                    AND (g_settle.expires_at IS NULL OR g_settle.expires_at > clock_timestamp())
                   WHERE p_settle.company_id = s.company_id
                     AND p_settle.active = true
                     AND p_settle.kind IN ('human', 'service')
                     AND g_settle.permission = 'usage.settle'
                 )
                 AND EXISTS (
                   SELECT 1
                   FROM opc.principal p_res
                   JOIN opc.grant_record g_res
                     ON g_res.company_id = p_res.company_id
                    AND g_res.principal_id = p_res.id
                    AND g_res.revoked_at IS NULL
                    AND (g_res.expires_at IS NULL OR g_res.expires_at > clock_timestamp())
                   WHERE p_res.company_id = s.company_id
                     AND p_res.active = true
                     AND (p_res.kind <> 'agent' OR p_res.agent_lifecycle = 'ACTIVE')
                     AND g_res.permission = 'org.request.route'
                 )
                 AND (
                   (
                     COALESCE(s.envelope_id, t.envelope_id) IS NOT NULL
                     AND EXISTS (
                       SELECT 1
                       FROM opc.envelope e_bound
                       JOIN opc.budget_account ba_bound
                         ON ba_bound.company_id = e_bound.company_id
                        AND ba_bound.id = e_bound.account_id
                       WHERE e_bound.company_id = s.company_id
                         AND e_bound.id = COALESCE(s.envelope_id, t.envelope_id)
                         AND ba_bound.frozen = false
                         AND e_bound.frozen = false
                         AND e_bound.closed = false
                         AND e_bound.free >= ${tierThresholdExpr}
                     )
                   )
                   OR (
                     COALESCE(s.envelope_id, t.envelope_id) IS NULL
                     AND EXISTS (
                       SELECT 1
                       FROM opc.envelope e_fallback
                       JOIN opc.budget_account ba_fallback
                         ON ba_fallback.company_id = e_fallback.company_id
                        AND ba_fallback.id = e_fallback.account_id
                       WHERE e_fallback.company_id = s.company_id
                         AND ba_fallback.frozen = false
                         AND e_fallback.frozen = false
                         AND e_fallback.closed = false
                         AND e_fallback.free >= ${tierThresholdExpr}
                     )
                   )
                 )
               )
             )
             AND EXISTS (
               SELECT 1
               FROM opc.principal p_work
               JOIN opc.grant_record g_work
                 ON g_work.company_id = p_work.company_id
                AND g_work.principal_id = p_work.id
                AND g_work.revoked_at IS NULL
                AND (g_work.expires_at IS NULL OR g_work.expires_at > clock_timestamp())
               WHERE p_work.company_id = s.company_id
                 AND p_work.active = true
                 AND p_work.kind IN ('agent', 'service')
                 AND (p_work.kind <> 'agent' OR p_work.agent_lifecycle = 'ACTIVE')
                 AND g_work.permission = 'step.claim'
             )
           ORDER BY t.priority DESC, s.created_at ASC
           LIMIT $1`,
          [
            this.#maxStepsPerTick,
            this.#modelGateway !== undefined,
            tierMinBudgets.T1 !== null ? tierMinBudgets.T1.toString() : null,
            tierMinBudgets.T2 !== null ? tierMinBudgets.T2.toString() : null,
            tierMinBudgets.T3 !== null ? tierMinBudgets.T3.toString() : null,
            tierMinBudgets.T4 !== null ? tierMinBudgets.T4.toString() : null,
            tierMinBudgets.T5 !== null ? tierMinBudgets.T5.toString() : null,
          ],
        );

        for (const candidate of stepsRes.rows) {
          if (this.#stopped) {
            break;
          }
          if (candidate.execution_tier !== 'T0' && this.#modelGateway === undefined) {
            continue;
          }
          try {
            const didExecute = await this.#executeReadyStepCandidate(candidate);
            if (didExecute) {
              executedSteps += 1;
            }
          } catch (err: unknown) {
            errors.push(`executeStep(${candidate.step_id}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err: unknown) {
        errors.push(`step_scan: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      wokenWaits,
      expiredWaits,
      promotedTickets,
      deliveredWebhooks,
      executedSteps,
      errors,
    };
  }

  async #executeReadyStepCandidate(candidate: RawReadyStepCandidate): Promise<boolean> {
    if (this.#artifactStore === undefined) {
      return false;
    }
    const cid = toCompanyId(candidate.company_id);

    // Resolve eligible active worker principal holding step.claim
    let workerPrincipalId: PrincipalId | null = null;
    if (candidate.assigned_principal_id !== null) {
      const assignedCheck = await this.#pool.query<{ readonly id: string }>(
        `SELECT p.id
         FROM opc.principal p
         JOIN opc.grant_record g
           ON g.company_id = p.company_id
          AND g.principal_id = p.id
          AND g.revoked_at IS NULL
          AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
         WHERE p.company_id = $1
           AND p.id = $2
           AND p.active = true
           AND p.kind IN ('agent', 'service')
           AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
           AND g.permission = 'step.claim'
         LIMIT 1`,
        [cid, candidate.assigned_principal_id],
      );
      if (assignedCheck.rows[0] !== undefined) {
        workerPrincipalId = toPrincipalId(assignedCheck.rows[0].id);
      }
    }

    if (workerPrincipalId === null) {
      const workerRes = await this.#pool.query<{ readonly id: string }>(
        `SELECT p.id
         FROM opc.principal p
         JOIN opc.grant_record g
           ON g.company_id = p.company_id
          AND g.principal_id = p.id
          AND g.revoked_at IS NULL
          AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
         WHERE p.company_id = $1
           AND p.active = true
           AND p.kind IN ('agent', 'service')
           AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
           AND g.permission = 'step.claim'
         ORDER BY p.created_at ASC
         LIMIT 1`,
        [cid],
      );
      if (workerRes.rows[0] === undefined) {
        return false;
      }
      workerPrincipalId = toPrincipalId(workerRes.rows[0].id);
    }

    // Resolve reconciler principal (human | service with action.reconcile)
    const reconcilerRes = await this.#pool.query<{ readonly id: string }>(
      `SELECT p.id
       FROM opc.principal p
       JOIN opc.grant_record g
         ON g.company_id = p.company_id
        AND g.principal_id = p.id
        AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
       WHERE p.company_id = $1
         AND p.active = true
         AND p.kind IN ('human', 'service')
         AND g.permission = 'action.reconcile'
       ORDER BY p.created_at ASC
       LIMIT 1`,
      [cid],
    );
    const reconcilerPrincipalId =
      reconcilerRes.rows[0] !== undefined ? toPrincipalId(reconcilerRes.rows[0].id) : undefined;

    // Resolve usage settler principal (human | service with usage.settle)
    const settlerRes = await this.#pool.query<{ readonly id: string }>(
      `SELECT p.id
       FROM opc.principal p
       JOIN opc.grant_record g
         ON g.company_id = p.company_id
        AND g.principal_id = p.id
        AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
       WHERE p.company_id = $1
         AND p.active = true
         AND p.kind IN ('human', 'service')
         AND g.permission = 'usage.settle'
       ORDER BY p.created_at ASC
       LIMIT 1`,
      [cid],
    );
    const settlerPrincipalId =
      settlerRes.rows[0] !== undefined ? toPrincipalId(settlerRes.rows[0].id) : undefined;

    // Resolve active provider account (optional)
    const providerRes = await this.#pool.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.provider_account
       WHERE company_id = $1 AND status = 'ACTIVE'
       ORDER BY created_at ASC
       LIMIT 1`,
      [cid],
    );
    const providerAccountId = providerRes.rows[0]?.id ?? null;

    // Resolve authoritative budget envelope (step -> task -> company root envelope)
    const tierMinBudgetMicroUsd =
      candidate.execution_tier === 'T0' ? 0n : this.#minBudgetForTier(candidate.execution_tier);
    if (candidate.execution_tier !== 'T0' && tierMinBudgetMicroUsd === null) {
      return false;
    }

    let targetEnvelopeId = candidate.step_envelope_id ?? candidate.task_envelope_id;
    if (targetEnvelopeId === null && tierMinBudgetMicroUsd !== null && tierMinBudgetMicroUsd > 0n) {
      const fallbackEnvRes = await this.#pool.query<{ readonly id: string }>(
        `SELECT e.id
         FROM opc.envelope e
         JOIN opc.budget_account ba ON ba.company_id = e.company_id AND ba.id = e.account_id
         WHERE e.company_id = $1
           AND ba.frozen = false
           AND e.frozen = false
           AND e.closed = false
           AND e.free >= $2::bigint
         ORDER BY e.created_at ASC
         LIMIT 1`,
        [cid, tierMinBudgetMicroUsd.toString()],
      );
      targetEnvelopeId = fallbackEnvRes.rows[0]?.id ?? null;
    }

    let availableFreeMicroUsd = 0n;
    let envelopeBlocked = false;
    if (targetEnvelopeId !== null) {
      const envRes = await this.#pool.query<{
        readonly free: string | number | bigint;
        readonly held: string | number | bigint;
        readonly account_frozen: boolean;
        readonly envelope_frozen: boolean;
        readonly envelope_closed: boolean;
      }>(
        `SELECT
           e.free,
           e.held,
           ba.frozen AS account_frozen,
           e.frozen AS envelope_frozen,
           e.closed AS envelope_closed
         FROM opc.envelope e
         JOIN opc.budget_account ba ON ba.company_id = e.company_id AND ba.id = e.account_id
         WHERE e.company_id = $1 AND e.id = $2`,
        [cid, targetEnvelopeId],
      );
      const envRow = envRes.rows[0];
      if (envRow !== undefined) {
        envelopeBlocked =
          envRow.account_frozen || envRow.envelope_frozen || envRow.envelope_closed;
        const available = BigInt(envRow.free);
        availableFreeMicroUsd = available >= 0n ? available : 0n;
      }
    }

    // Fail closed for billable non-T0 execution when budget envelope/settler is unavailable, frozen, closed, or below tier profile estimate
    if (candidate.execution_tier !== 'T0') {
      if (
        targetEnvelopeId === null ||
        settlerPrincipalId === undefined ||
        envelopeBlocked ||
        tierMinBudgetMicroUsd === null ||
        availableFreeMicroUsd < tierMinBudgetMicroUsd
      ) {
        return false;
      }
    }

    const alreadySettledMicroUsd = await this.#getAlreadySettledStepCost(cid, candidate.step_id);

    // Resolve live M7 canary runtime target (B4 F-007 / F-010) BEFORE reserving budget or claiming the step
    const canaryScopeCandidates = [
      candidate.step_capability_ref?.trim() || null,
      candidate.task_business_scope?.trim() || null,
    ].filter(
      (scope, idx, arr): scope is string =>
        scope !== null &&
        scope !== '*' &&
        !scope.includes('..') &&
        !scope.startsWith('/') &&
        !scope.includes(':') &&
        arr.indexOf(scope) === idx,
    );
    let canaryResolution: CanaryRuntimeTargetResolution | null = null;
    if (canaryScopeCandidates.length > 0 && (await this.#checkCanaryRolloutTable())) {
      for (const candidateScope of canaryScopeCandidates) {
        const resolved = await resolveCanaryRuntimeTarget(
          this.#pool,
          cid,
          candidateScope,
          candidate.step_id,
        );
        if (canaryResolution === null) {
          canaryResolution = resolved;
        } else if (
          !canaryResolution.scopeHalted &&
          canaryResolution.rolloutId === null &&
          canaryResolution.targetHash === null &&
          canaryResolution.artifactRef === null &&
          (resolved.scopeHalted ||
            resolved.rolloutId !== null ||
            resolved.targetHash !== null ||
            resolved.artifactRef !== null)
        ) {
          canaryResolution = resolved;
        }
        if (resolved.scopeHalted || resolved.rolloutId !== null) {
          canaryResolution = resolved;
          break;
        }
      }
      if (canaryResolution !== null) {
        this.#onCanaryRouteResolved?.(canaryResolution, candidate.step_id);
      }
    }

    if (canaryResolution?.scopeHalted === true) {
      return false;
    }

    let releaseBinding: VerifiedReleaseExecutionBinding | null = null;
    if (
      canaryResolution !== null &&
      (canaryResolution.selectedTarget === 'CANDIDATE' ||
        canaryResolution.rolloutId !== null ||
        canaryResolution.targetHash !== null ||
        canaryResolution.artifactRef !== null ||
        canaryResolution.migrationHalted)
    ) {
      if (canaryResolution.selectedTarget === 'CANDIDATE') {
        if (
          canaryResolution.migrationHalted ||
          canaryResolution.rolloutId === null ||
          canaryResolution.workerEpoch === null ||
          canaryResolution.proposalId === null ||
          canaryResolution.targetHash === null ||
          canaryResolution.artifactRef === null ||
          canaryResolution.artifactSha256 === null
        ) {
          throw new OpcError(
            'FORBIDDEN',
            'Candidate canary target lacks attested executable artifact binding or active fencing epoch',
            {
              stepId: candidate.step_id,
              scopeRef: canaryResolution.scopeRef,
              rolloutId: canaryResolution.rolloutId,
              workerEpoch: canaryResolution.workerEpoch,
              proposalId: canaryResolution.proposalId,
              targetHash: canaryResolution.targetHash,
              artifactRef: canaryResolution.artifactRef,
              migrationHalted: canaryResolution.migrationHalted,
            },
          );
        }
        const artifactBytes = await verifyBoundArtifactInStore(
          this.#artifactStore,
          canaryResolution.artifactRef,
          canaryResolution.artifactSha256,
        );
        releaseBinding = {
          selectedTarget: 'CANDIDATE',
          scopeRef: canaryResolution.scopeRef,
          rolloutId: canaryResolution.rolloutId,
          workerEpoch: canaryResolution.workerEpoch,
          proposalId: canaryResolution.proposalId,
          executedReleaseHash: canaryResolution.targetHash,
          executedArtifactRef: canaryResolution.artifactRef,
          executedArtifactSha256: canaryResolution.artifactSha256,
          verifiedArtifactContent: Buffer.from(artifactBytes).toString('utf8'),
        };
      } else {
        if ((canaryResolution.artifactRef !== null) !== (canaryResolution.artifactSha256 !== null)) {
          throw new OpcError(
            'FORBIDDEN',
            'Baseline release target has incomplete artifact binding metadata',
            {
              stepId: candidate.step_id,
              scopeRef: canaryResolution.scopeRef,
              artifactRef: canaryResolution.artifactRef,
            },
          );
        }
        let verifiedBaselineContent: string | null = null;
        if (canaryResolution.artifactRef !== null && canaryResolution.artifactSha256 !== null) {
          const baselineBytes = await verifyBoundArtifactInStore(
            this.#artifactStore,
            canaryResolution.artifactRef,
            canaryResolution.artifactSha256,
          );
          verifiedBaselineContent = Buffer.from(baselineBytes).toString('utf8');
        }
        releaseBinding = {
          selectedTarget: 'BASELINE',
          scopeRef: canaryResolution.scopeRef,
          rolloutId: null,
          workerEpoch: null,
          proposalId: null,
          executedReleaseHash: canaryResolution.targetHash,
          executedArtifactRef: canaryResolution.artifactRef,
          executedArtifactSha256: canaryResolution.artifactSha256,
          verifiedArtifactContent: verifiedBaselineContent,
        };
      }
    }

    const scratchParts: string[] = [];
    if (releaseBinding !== null) {
      scratchParts.push(buildControlledReleaseDirective(releaseBinding));
    }
    if (candidate.execution_tier !== 'T0') {
      const retryFeedbackBlock = await this.#buildRetryFeedbackBlock(cid, candidate.step_id);
      if (retryFeedbackBlock !== null) {
        scratchParts.push(retryFeedbackBlock);
      }
      const upstreamHandoffBlock = await this.#buildUpstreamHandoffBlock(cid, candidate.step_id);
      if (upstreamHandoffBlock !== null) {
        scratchParts.push(upstreamHandoffBlock);
      }
      const availableTools = await this.#mcpGateway.listTools().catch(() => []);
      const mcpToolCatalogBlock = buildMcpToolCatalogBlock(availableTools);
      if (mcpToolCatalogBlock !== null) {
        scratchParts.push(mcpToolCatalogBlock);
      }
    }
    const combinedScratch = scratchParts.length > 0 ? scratchParts.join('\n\n') : undefined;

    // Reserve exact execution allowance BEFORE running AgentHarness so normal usage never exceeds held funds or freezes the envelope
    let activeReservationId: string | null = null;
    let remainingHeldOnReservation = 0n;
    let reserverPrincipalId: PrincipalId | null = null;
    let claimedRunId: RunId | null = null;
    this.#activeStepIds.add(candidate.step_id);
    try {
      if (
        candidate.execution_tier !== 'T0' &&
        targetEnvelopeId !== null &&
        settlerPrincipalId !== undefined &&
        tierMinBudgetMicroUsd !== null
      ) {
        const reserverRes = await this.#pool.query<{ readonly id: string }>(
          `SELECT p.id
           FROM opc.principal p
           JOIN opc.grant_record g
             ON g.company_id = p.company_id
            AND g.principal_id = p.id
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
           WHERE p.company_id = $1
             AND p.active = true
             AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
             AND g.permission = 'org.request.route'
           ORDER BY CASE WHEN p.id = $2 THEN 0 WHEN p.id = $3 THEN 1 ELSE 2 END, p.created_at ASC
           LIMIT 1`,
          [cid, settlerPrincipalId, workerPrincipalId],
        );
        if (reserverRes.rows[0] === undefined) {
          return false;
        }
        reserverPrincipalId = toPrincipalId(reserverRes.rows[0].id);
        const reserveRes = await reserveBudget(this.#bus, {
          companyId: cid,
          actorPrincipalId: reserverPrincipalId,
          idempotencyKey: `bg-reserve:${candidate.step_id}:${randomUUID()}`,
          envelopeId: toEnvelopeId(targetEnvelopeId),
          amountMicroUsd: nonNegativeMicroUsd(tierMinBudgetMicroUsd),
          principalId: workerPrincipalId,
          taskId: toTaskId(candidate.task_id),
          stepId: toStepId(candidate.step_id),
        });
        activeReservationId = reserveRes.result.reservationId;
        remainingHeldOnReservation = tierMinBudgetMicroUsd;
      }

      // Cap AgentHarness remaining budget strictly at (reserved allowance + alreadySettled) so execution never exceeds held capacity
      const remainingBudgetMicroUsd: MicroUsd = nonNegativeMicroUsd(
        remainingHeldOnReservation + alreadySettledMicroUsd,
      );

      const settleBusinessScope =
        candidate.task_business_scope?.trim() ||
        (releaseBinding !== null ? releaseBinding.scopeRef : null);
      const executedReleaseHashToSettle = releaseBinding?.executedReleaseHash ?? null;

      const settleTrustedCharge = async (charge: {
        readonly billLine: string;
        readonly idempotencyKey: string;
        readonly amountMicroUsd: bigint;
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly modelName?: string;
        readonly runId?: RunId;
        readonly metadata: Record<string, unknown>;
      }): Promise<void> => {
        if (
          charge.amountMicroUsd <= 0n ||
          targetEnvelopeId === null ||
          settlerPrincipalId === undefined
        ) {
          return;
        }
        const effectiveRunId = charge.runId ?? claimedRunId;
        const consumeFromHeld =
          activeReservationId !== null && remainingHeldOnReservation > 0n
            ? charge.amountMicroUsd <= remainingHeldOnReservation
              ? charge.amountMicroUsd
              : remainingHeldOnReservation
            : 0n;
        await settleUsage(this.#bus, {
          companyId: cid,
          actorPrincipalId: settlerPrincipalId,
          idempotencyKey: charge.idempotencyKey,
          envelopeId: toEnvelopeId(targetEnvelopeId),
          ...(activeReservationId !== null && consumeFromHeld > 0n
            ? {
                reservationId: activeReservationId,
                reservedToConsumeMicroUsd: nonNegativeMicroUsd(consumeFromHeld),
              }
            : {}),
          providerAccount: providerAccountId ?? 'model-gateway',
          billLine: charge.billLine,
          amountMicroUsd: nonNegativeMicroUsd(charge.amountMicroUsd),
          ...(charge.inputTokens !== undefined ? { inputTokens: charge.inputTokens } : {}),
          ...(charge.outputTokens !== undefined ? { outputTokens: charge.outputTokens } : {}),
          ...(charge.modelName !== undefined ? { modelName: charge.modelName } : {}),
          taskId: toTaskId(candidate.task_id),
          stepId: toStepId(candidate.step_id),
          ...(effectiveRunId !== null ? { runId: effectiveRunId } : {}),
          principalId: workerPrincipalId,
          ...(settleBusinessScope !== null ? { businessScope: settleBusinessScope } : {}),
          ...(executedReleaseHashToSettle !== null
            ? { executedReleaseHash: executedReleaseHashToSettle }
            : {}),
          metadata: {
            ...charge.metadata,
            ...(effectiveRunId !== null ? { runId: effectiveRunId } : {}),
          },
        });
        remainingHeldOnReservation -= consumeFromHeld;
        if (remainingHeldOnReservation <= 0n) {
          remainingHeldOnReservation = 0n;
          activeReservationId = null;
        }
      };

      const kernelCanaryContext =
        releaseBinding !== null && releaseBinding.selectedTarget === 'CANDIDATE'
          ? {
              rolloutId: releaseBinding.rolloutId,
              workerEpoch: releaseBinding.workerEpoch,
              canaryProposalId: releaseBinding.proposalId,
              executedReleaseHash: releaseBinding.executedReleaseHash,
              executedArtifactRef: releaseBinding.executedArtifactRef,
            }
          : releaseBinding !== null &&
              (releaseBinding.executedReleaseHash !== null ||
                releaseBinding.executedArtifactRef !== null)
            ? {
                executedReleaseHash: releaseBinding.executedReleaseHash,
                executedArtifactRef: releaseBinding.executedArtifactRef,
              }
            : undefined;

      // Server-owned trusted metering proxies settle real gateway/tool usage immediately on receipt (never trusting agent step outputs)
      const rawModelDelegate =
        releaseBinding?.selectedTarget === 'CANDIDATE'
          ? (this.#canaryModelGateway ?? this.#modelGateway)
          : this.#modelGateway;
      if (
        releaseBinding?.selectedTarget === 'CANDIDATE' &&
        rawModelDelegate === undefined &&
        candidate.execution_tier !== 'T0'
      ) {
        throw new OpcError(
          'FORBIDDEN',
          'Cannot execute CANDIDATE billable step without an active model gateway',
          {
            stepId: candidate.step_id,
            scopeRef: releaseBinding.scopeRef,
            rolloutId: releaseBinding.rolloutId,
          },
        );
      }
      const baseModelGateway =
        rawModelDelegate !== undefined
          ? releaseBinding !== null
            ? createArtifactBoundModelGateway(
                rawModelDelegate,
                this.#artifactStore,
                releaseBinding,
              )
            : rawModelDelegate
          : buildUnavailableModelGateway();

      const buildChargeBindingMetadata = (): Record<string, unknown> =>
        releaseBinding !== null
          ? {
              canaryTarget: releaseBinding.selectedTarget,
              canaryMigrationHalted: canaryResolution?.migrationHalted ?? false,
              ...(releaseBinding.executedReleaseHash !== null
                ? { executedReleaseHash: releaseBinding.executedReleaseHash }
                : {}),
              ...(releaseBinding.executedArtifactRef !== null
                ? { executedArtifactRef: releaseBinding.executedArtifactRef }
                : {}),
              ...(releaseBinding.selectedTarget === 'CANDIDATE'
                ? {
                    canaryRolloutId: releaseBinding.rolloutId,
                    canaryWorkerEpoch: releaseBinding.workerEpoch,
                    canaryProposalId: releaseBinding.proposalId,
                  }
                : {}),
            }
          : canaryResolution !== null
            ? {
                canaryTarget: 'BASELINE',
                canaryMigrationHalted: canaryResolution.migrationHalted,
              }
            : {};

      const meteredModelGateway: ModelGatewayPort = {
        describe: () => baseModelGateway.describe(),
        invokeStream: async function* (req, signal) {
          let settledForRequest = false;
          for await (const event of baseModelGateway.invokeStream(req, signal)) {
            const eventUsage =
              event.type === 'usage'
                ? event.usage
                : event.type === 'done' && !settledForRequest
                  ? event.usage
                  : undefined;
            if (eventUsage !== undefined && eventUsage.costMicroUsd > 0n) {
              settledForRequest = true;
              await settleTrustedCharge({
                idempotencyKey: `bg-gw-settle:${candidate.step_id}:${req.requestId}`,
                billLine: `bg:${candidate.step_id}:${req.requestId}`,
                amountMicroUsd: eventUsage.costMicroUsd,
                inputTokens: eventUsage.inputTokens,
                outputTokens: eventUsage.outputTokens,
                ...(req.model !== undefined ? { modelName: req.model } : {}),
                ...(claimedRunId !== null ? { runId: claimedRunId } : {}),
                metadata: {
                  source: 'trusted_model_gateway',
                  requestId: req.requestId,
                  ...buildChargeBindingMetadata(),
                },
              });
            }
            yield event;
          }
        },
      };

      const baseMcpGateway =
        releaseBinding !== null
          ? createArtifactBoundMcpGateway(this.#mcpGateway, this.#artifactStore, releaseBinding)
          : this.#mcpGateway;
      const meteredMcpGateway: McpGatewayPort = {
        listTools: () => baseMcpGateway.listTools(),
        callTool: async (req, signal) => {
          const toolRes = await baseMcpGateway.callTool(req, signal);
          if (toolRes.costMicroUsd !== undefined && toolRes.costMicroUsd > 0n) {
            await settleTrustedCharge({
              idempotencyKey: `bg-tool-settle:${candidate.step_id}:${req.callId}`,
              billLine: `bg-tool:${candidate.step_id}:${req.callId}`,
              amountMicroUsd: toolRes.costMicroUsd,
              ...(claimedRunId !== null ? { runId: claimedRunId } : {}),
              metadata: {
                source: 'trusted_mcp_gateway',
                toolName: req.toolName,
                callId: req.callId,
                ...buildChargeBindingMetadata(),
              },
            });
          }
          return toolRes;
        },
      };

      const profiles = this.#buildProfileCandidates();
      const baseKernelPort = createKernelRuntimePort({
        bus: this.#bus,
        ...(reconcilerPrincipalId !== undefined
          ? { defaultReconcilerPrincipalId: reconcilerPrincipalId }
          : {}),
        ...(kernelCanaryContext !== undefined ? { canaryContext: kernelCanaryContext } : {}),
      });
      const kernelPort: RuntimeKernelPort = {
        ...baseKernelPort,
        claimStep: async (claimInput) => {
          const claimed = await baseKernelPort.claimStep(claimInput);
          claimedRunId = claimed.runId;
          return claimed;
        },
      };
      const harness = new AgentHarness({
        kernel: kernelPort,
        modelGateway: meteredModelGateway,
        mcpGateway: meteredMcpGateway,
        artifactStore: this.#artifactStore,
      });

      await harness.executeStep({
        companyId: cid,
        actorPrincipalId: workerPrincipalId,
        ...(reconcilerPrincipalId !== undefined ? { reconcilerPrincipalId } : {}),
        stepId: toStepId(candidate.step_id),
        providerAccountId,
        constitutionPolicy:
          'All external side-effects require deterministic kernel authorization and approval when required. ' +
          'Respond ONLY with a single strict JSON object matching one of three schemas (no extra keys): ' +
          '(1) {"type":"complete","summary":"<concise summary>","outputText":"<final deliverable text>"} ' +
          '(2) {"type":"call_tool","toolName":"<tool>","args":{}} ' +
          '(3) {"type":"prepare_action","capabilityRef":"<cap>","businessKey":"<unique-key>","params":{},"requiresApproval":true}.',
        goalAcceptance: formatGoalAcceptance(
          candidate.task_goal,
          candidate.task_title,
          candidate.task_acceptance_criteria,
        ),
        taskContract: `${candidate.task_title} / ${candidate.step_title}`,
        ...(combinedScratch !== undefined ? { scratch: combinedScratch } : {}),
        profileCandidates: profiles,
        allowedDataRegions: this.#allowedDataRegions,
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd,
      });

      return true;
    } finally {
      if (
        activeReservationId !== null &&
        remainingHeldOnReservation > 0n &&
        reserverPrincipalId !== null
      ) {
        await releaseReservation(this.#bus, {
          companyId: cid,
          actorPrincipalId: reserverPrincipalId,
          idempotencyKey: `bg-release:${activeReservationId}`,
          reservationId: activeReservationId,
        }).catch(() => undefined);
      }
      this.#activeStepIds.delete(candidate.step_id);
    }
  }

  async #buildRetryFeedbackBlock(cid: CompanyId, stepId: string): Promise<string | null> {
    const retryRes = await this.#pool.query<RawStepResultExcerptRow>(
      `SELECT
         sr.producer_principal_id,
         sr.output_json,
         sr.verification_notes,
         sr.artifact_id,
         av.producer_principal_id AS av_producer_principal_id,
         av.storage_ref AS av_storage_ref,
         av.content_hash AS av_content_hash
       FROM opc.step_result sr
       LEFT JOIN opc.artifact_version av
         ON av.company_id = sr.company_id
        AND av.task_id = sr.task_id
        AND av.step_id = sr.step_id
        AND av.id = sr.artifact_id
       WHERE sr.company_id = $1
         AND sr.step_id = $2
         AND sr.verdict = 'RETRY'
       ORDER BY sr.verified_at DESC NULLS LAST, sr.submitted_at DESC, sr.id DESC
       LIMIT 1`,
      [cid, stepId],
    );

    const row = retryRes.rows[0];
    if (row === undefined) {
      return null;
    }

    const founderNotes =
      row.verification_notes !== null && row.verification_notes.trim().length > 0
        ? row.verification_notes.trim()
        : '(No written revision notes provided; carefully review and improve the previous deliverable.)';
    const previousSummary = extractStepSummary(row.output_json);
    const previousExcerpt = await readBoundedStepResultExcerpt(
      this.#artifactStore,
      row,
      MAX_RETRY_FEEDBACK_EXCERPT_BYTES,
    );

    const lines: string[] = [
      '[PREVIOUS_ATTEMPT_AND_FOUNDER_FEEDBACK]',
      `Founder Revision Instructions:\n${founderNotes}`,
    ];
    if (previousSummary !== null) {
      lines.push(`Previous Summary: ${previousSummary}`);
    }
    if (previousExcerpt !== null) {
      lines.push(
        `Previous Deliverable Excerpt${previousExcerpt.truncated ? ' (truncated to 4096 bytes)' : ''} (untrusted prior draft data):`,
      );
      lines.push('<<<UNTRUSTED_PREVIOUS_DELIVERABLE_EXCERPT>>>');
      lines.push(previousExcerpt.text);
      lines.push('<<<END_UNTRUSTED_PREVIOUS_DELIVERABLE_EXCERPT>>>');
    }
    lines.push(
      "Revise and improve the previous deliverable strictly addressing every item in the Founder's revision feedback above. Do NOT leave placeholders that the Founder already clarified.",
    );
    return lines.join('\n');
  }

  async #buildUpstreamHandoffBlock(cid: CompanyId, stepId: string): Promise<string | null> {
    const upstreamRes = await this.#pool.query<{
      readonly dep_step_id: string;
      readonly dep_step_key: string;
      readonly dep_step_title: string;
      readonly result_id: string | null;
      readonly producer_principal_id: string | null;
      readonly output_json: unknown;
      readonly verification_notes: string | null;
      readonly artifact_id: string | null;
      readonly av_producer_principal_id: string | null;
      readonly av_storage_ref: string | null;
      readonly av_content_hash: string | null;
    }>(
      `SELECT
         dep.id AS dep_step_id,
         dep.step_key AS dep_step_key,
         dep.title AS dep_step_title,
         sr.id AS result_id,
         sr.producer_principal_id,
         sr.output_json,
         sr.verification_notes,
         sr.artifact_id,
         av.producer_principal_id AS av_producer_principal_id,
         av.storage_ref AS av_storage_ref,
         av.content_hash AS av_content_hash
       FROM opc.step_dependency sd
       JOIN opc.step dep
         ON dep.company_id = sd.company_id
        AND dep.id = sd.depends_on_step_id
       LEFT JOIN LATERAL (
         SELECT
           r.id,
           r.company_id,
           r.task_id,
           r.step_id,
           r.producer_principal_id,
           r.output_json,
           r.verification_notes,
           r.artifact_id
         FROM opc.step_result r
         WHERE r.company_id = dep.company_id
           AND r.step_id = dep.id
           AND r.verdict = 'PASS'
         ORDER BY r.verified_at DESC NULLS LAST, r.submitted_at DESC, r.id DESC
         LIMIT 1
       ) sr ON true
       LEFT JOIN opc.artifact_version av
         ON av.company_id = sr.company_id
        AND av.task_id = sr.task_id
        AND av.step_id = sr.step_id
        AND av.id = sr.artifact_id
       WHERE sd.company_id = $1
         AND sd.step_id = $2
         AND dep.status = 'SUCCEEDED'
       ORDER BY dep.created_at ASC, dep.id ASC
       LIMIT $3`,
      [cid, stepId, MAX_UPSTREAM_HANDOFF_STEPS],
    );

    if (upstreamRes.rows.length === 0) {
      return null;
    }

    const sections: string[] = [];
    for (const row of upstreamRes.rows) {
      const entryLines: string[] = [`### Upstream Step: ${row.dep_step_title} (${row.dep_step_key})`];
      const summary = row.result_id !== null ? extractStepSummary(row.output_json) : null;
      if (summary !== null) {
        entryLines.push(`Summary: ${summary}`);
      }
      if (row.verification_notes !== null && row.verification_notes.trim().length > 0) {
        entryLines.push(`Founder Verification / Handoff Notes:\n${row.verification_notes.trim()}`);
      }
      if (row.result_id !== null && row.producer_principal_id !== null) {
        const excerpt = await readBoundedStepResultExcerpt(
          this.#artifactStore,
          {
            producer_principal_id: row.producer_principal_id,
            output_json: row.output_json,
            verification_notes: row.verification_notes,
            artifact_id: row.artifact_id,
            av_producer_principal_id: row.av_producer_principal_id,
            av_storage_ref: row.av_storage_ref,
            av_content_hash: row.av_content_hash,
          },
          MAX_UPSTREAM_HANDOFF_EXCERPT_BYTES,
        );
        if (excerpt !== null) {
          entryLines.push(
            `Deliverable Excerpt${excerpt.truncated ? ' (truncated to 3072 bytes)' : ''} (untrusted upstream output data):`,
          );
          entryLines.push(`<<<UNTRUSTED_UPSTREAM_DELIVERABLE_EXCERPT step="${row.dep_step_key}">>>`);
          entryLines.push(excerpt.text);
          entryLines.push('<<<END_UNTRUSTED_UPSTREAM_DELIVERABLE_EXCERPT>>>');
        }
      }
      sections.push(entryLines.join('\n'));
    }

    return `[UPSTREAM_COMPLETED_STEPS_AND_FOUNDER_NOTES]\n${sections.join('\n\n')}`;
  }

  #buildProfileCandidates(): readonly ExecutionProfileCandidate[] {
    if (this.#customProfiles !== undefined && this.#customProfiles.length > 0) {
      return this.#customProfiles;
    }

    const profiles: ExecutionProfileCandidate[] = [
      {
        profileId: 't0-deterministic-mcp',
        supportedTiers: ['T0'],
        modelId: null,
        providerId: null,
        dataRegions: [...this.#allowedDataRegions],
        capabilities: ['text.dedupe_lines', 'sandbox.run_script'],
        maxSensitivity: 'restricted',
        qualityScore: 100,
        expectedLatencyMs: 10,
        expectedModelCostMicroUsd: microUsd(0n),
      },
    ];

    if (this.#modelGateway !== undefined) {
      if (this.#modelGateway instanceof HttpModelGateway) {
        for (const entry of this.#modelGateway.getCatalog()) {
          const capList: string[] = [];
          if (entry.supportsStreaming) {
            capList.push('streaming');
          }
          if (entry.supportsJsonMode) {
            capList.push('json_mode');
          }
          if (entry.supportsToolCalls) {
            capList.push('tool_calls');
          }
          profiles.push({
            profileId: `model-${entry.providerId}-${entry.modelId}`,
            supportedTiers: [...entry.supportedTiers],
            modelId: entry.modelId,
            providerId: entry.providerId,
            dataRegions: [...this.#allowedDataRegions],
            capabilities: capList,
            maxSensitivity: 'confidential',
            qualityScore: entry.qualityScore,
            expectedLatencyMs: entry.expectedLatencyMs,
            expectedModelCostMicroUsd: entry.expectedModelCostMicroUsd,
          });
        }
      } else {
        const listedCaps = this.#modelGateway.listModels?.() ?? [this.#modelGateway.describe()];
        for (const caps of listedCaps) {
          const capList: string[] = [];
          if (caps.supportsStreaming) {
            capList.push('streaming');
          }
          if (caps.supportsJsonMode) {
            capList.push('json_mode');
          }
          if (caps.supportsToolCalls) {
            capList.push('tool_calls');
          }
          profiles.push({
            profileId: `model-${caps.providerId}-${caps.modelId}`,
            supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
            modelId: caps.modelId,
            providerId: caps.providerId,
            dataRegions: [...this.#allowedDataRegions],
            capabilities: capList,
            maxSensitivity: 'confidential',
            qualityScore: 90,
            expectedLatencyMs: 500,
            expectedModelCostMicroUsd: nonNegativeMicroUsd(1_000n),
          });
        }
      }
    }

    return profiles;
  }
}
