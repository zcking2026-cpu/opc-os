import { randomUUID } from 'node:crypto';
import {
  LocalArtifactStore,
  ManagedMcpGateway,
  WebhookNotificationAdapter,
  type McpGatewayPort,
  type ModelGatewayPort,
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
} from '@opc/shared';
import type { Pool } from 'pg';

export const SYSTEM_WEBHOOK_OUTBOX_PURPOSE = 'system.webhook_outbox';
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_STEPS_PER_TICK = 4;

/**
 * Production hexagonal bridge mapping `@opc/runtime`'s narrow `RuntimeKernelPort`
 * onto `@opc/kernel`'s PostgreSQL-backed `CommandBus` services.
 */
export function createKernelRuntimePort(deps: {
  readonly bus: CommandBus;
  readonly defaultReconcilerPrincipalId?: PrincipalId;
}): RuntimeKernelPort {
  return {
    async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
      const execResult = await claimStep(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: input.stepId,
        idempotencyKey: input.idempotencyKey,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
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
  readonly step_id: string;
  readonly step_key: string;
  readonly step_title: string;
  readonly execution_tier: string;
  readonly assigned_principal_id: string | null;
  readonly step_envelope_id: string | null;
  readonly task_envelope_id: string | null;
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

  constructor(deps: OpcServerBackgroundRuntimeDeps) {
    this.#pool = deps.pool;
    this.#bus = deps.bus;
    this.#artifactStore = deps.artifactStore;
    this.#modelGateway = deps.modelGateway;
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

  #minBillableBudgetMicroUsd(): bigint {
    const profiles = this.#buildProfileCandidates();
    let minCost: bigint | null = null;
    for (const p of profiles) {
      if (p.supportedTiers.some((tier) => tier !== 'T0')) {
        const c = BigInt(p.expectedModelCostMicroUsd);
        if (minCost === null || c < minCost) {
          minCost = c;
        }
      }
    }
    return minCost !== null && minCost > 0n ? minCost : 1n;
  }

  async #getAlreadySettledStepCost(cid: CompanyId, stepId: string): Promise<bigint> {
    const res = await this.#pool.query<{ readonly settled_sum: string | number | bigint }>(
      `SELECT COALESCE(SUM(amount), 0) AS settled_sum
       FROM opc.usage_entry
       WHERE company_id = $1
         AND step_id = $2
         AND bill_line LIKE 'bg:%'`,
      [cid, stepId],
    );
    return BigInt(res.rows[0]?.settled_sum ?? 0);
  }

  async #settleUnbilledStepDelta(params: {
    readonly companyId: CompanyId;
    readonly taskId: string;
    readonly stepId: string;
    readonly workerPrincipalId: PrincipalId;
    readonly settlerPrincipalId: PrincipalId;
    readonly envelopeId: string;
    readonly reservationId?: string | null;
    readonly providerAccountId: string | null;
    readonly cumulativeIncurredMicroUsd: bigint;
    readonly modelCostMicroUsd: bigint;
    readonly toolCostMicroUsd: bigint;
    readonly metadata: Record<string, unknown>;
  }): Promise<bigint> {
    const alreadySettled = await this.#getAlreadySettledStepCost(params.companyId, params.stepId);
    const delta = params.cumulativeIncurredMicroUsd - alreadySettled;
    if (delta <= 0n) {
      return 0n;
    }

    const rangeTag = `${params.stepId}:${alreadySettled.toString()}:${params.cumulativeIncurredMicroUsd.toString()}`;
    await settleUsage(this.#bus, {
      companyId: params.companyId,
      actorPrincipalId: params.settlerPrincipalId,
      idempotencyKey: `bg-settle:${rangeTag}`,
      envelopeId: toEnvelopeId(params.envelopeId),
      ...(params.reservationId !== undefined && params.reservationId !== null
        ? { reservationId: params.reservationId }
        : {}),
      providerAccount: params.providerAccountId ?? 'model-gateway',
      billLine: `bg:${rangeTag}`,
      amountMicroUsd: nonNegativeMicroUsd(delta),
      taskId: toTaskId(params.taskId),
      stepId: toStepId(params.stepId),
      principalId: params.workerPrincipalId,
      metadata: {
        ...params.metadata,
        alreadySettledMicroUsd: alreadySettled.toString(),
        cumulativeIncurredMicroUsd: params.cumulativeIncurredMicroUsd.toString(),
        settledDeltaMicroUsd: delta.toString(),
        modelCostMicroUsd: params.modelCostMicroUsd.toString(),
        toolCostMicroUsd: params.toolCostMicroUsd.toString(),
      },
    });
    return delta;
  }

  /**
   * Durable post-execution billing recovery sweep: reconciles any step whose persisted
   * checkpoint or step_result recorded higher cumulative model/tool cost than the sum
   * already settled under `bg:%` bill lines (works even after step completion or stop).
   */
  async #reconcileUnsettledStepUsage(errors: string[]): Promise<void> {
    try {
      const unsettledRes = await this.#pool.query<{
        readonly company_id: string;
        readonly task_id: string;
        readonly step_id: string;
        readonly step_envelope_id: string | null;
        readonly task_envelope_id: string | null;
        readonly assigned_principal_id: string | null;
        readonly producer_principal_id: string | null;
        readonly recorded_model_cost: string;
        readonly recorded_tool_cost: string;
        readonly recorded_total: string;
        readonly settled_total: string;
      }>(
        `WITH recorded_costs AS (
           SELECT
             company_id,
             step_id,
             COALESCE(NULLIF(payload_json->>'totalModelCostMicroUsd', ''), '0') AS model_str,
             COALESCE(NULLIF(payload_json->>'totalToolCostMicroUsd', ''), '0') AS tool_str,
             NULL::uuid AS producer_principal_id
           FROM opc.checkpoint
           WHERE (payload_json ? 'totalModelCostMicroUsd' OR payload_json ? 'totalToolCostMicroUsd')
             AND COALESCE(NULLIF(payload_json->>'totalModelCostMicroUsd', ''), '0') ~ '^[0-9]+$'
             AND COALESCE(NULLIF(payload_json->>'totalToolCostMicroUsd', ''), '0') ~ '^[0-9]+$'
           UNION ALL
           SELECT
             company_id,
             step_id,
             COALESCE(NULLIF(output_json->>'totalModelCostMicroUsd', ''), '0') AS model_str,
             COALESCE(NULLIF(output_json->>'totalToolCostMicroUsd', ''), '0') AS tool_str,
             producer_principal_id
           FROM opc.step_result
           WHERE (output_json ? 'totalModelCostMicroUsd' OR output_json ? 'totalToolCostMicroUsd')
             AND COALESCE(NULLIF(output_json->>'totalModelCostMicroUsd', ''), '0') ~ '^[0-9]+$'
             AND COALESCE(NULLIF(output_json->>'totalToolCostMicroUsd', ''), '0') ~ '^[0-9]+$'
         ),
         max_recorded AS (
           SELECT
             company_id,
             step_id,
             MAX(model_str::bigint) AS recorded_model_cost,
             MAX(tool_str::bigint) AS recorded_tool_cost,
             MAX(model_str::bigint + tool_str::bigint) AS recorded_total,
             (ARRAY_AGG(producer_principal_id) FILTER (WHERE producer_principal_id IS NOT NULL))[1] AS producer_principal_id
           FROM recorded_costs
           GROUP BY company_id, step_id
         ),
         settled_bg AS (
           SELECT
             company_id,
             step_id,
             COALESCE(SUM(amount), 0) AS settled_total
           FROM opc.usage_entry
           WHERE step_id IS NOT NULL
             AND bill_line LIKE 'bg:%'
           GROUP BY company_id, step_id
         )
         SELECT
           s.company_id,
           s.task_id,
           s.id AS step_id,
           s.envelope_id AS step_envelope_id,
           t.envelope_id AS task_envelope_id,
           s.assigned_principal_id,
           mr.producer_principal_id,
           mr.recorded_model_cost::text AS recorded_model_cost,
           mr.recorded_tool_cost::text AS recorded_tool_cost,
           mr.recorded_total::text AS recorded_total,
           COALESCE(sb.settled_total, 0)::text AS settled_total
         FROM max_recorded mr
         JOIN opc.step s ON s.company_id = mr.company_id AND s.id = mr.step_id
         JOIN opc.task t ON t.company_id = s.company_id AND t.id = s.task_id
         LEFT JOIN settled_bg sb ON sb.company_id = mr.company_id AND sb.step_id = mr.step_id
         WHERE mr.recorded_total > COALESCE(sb.settled_total, 0)
         ORDER BY s.updated_at ASC
         LIMIT 25`,
      );

      for (const row of unsettledRes.rows) {
        if (this.#stopped) {
          break;
        }
        try {
          const cid = toCompanyId(row.company_id);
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
          const settlerId = settlerRes.rows[0]?.id;
          if (settlerId === undefined) {
            continue;
          }

          let targetEnvelopeId = row.step_envelope_id ?? row.task_envelope_id;
          if (targetEnvelopeId === null) {
            const envFallback = await this.#pool.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.envelope
               WHERE company_id = $1
               ORDER BY created_at ASC
               LIMIT 1`,
              [cid],
            );
            targetEnvelopeId = envFallback.rows[0]?.id ?? null;
          }
          if (targetEnvelopeId === null) {
            continue;
          }

          const providerRes = await this.#pool.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.provider_account
             WHERE company_id = $1 AND status = 'ACTIVE'
             ORDER BY created_at ASC
             LIMIT 1`,
            [cid],
          );
          const providerAccountId = providerRes.rows[0]?.id ?? null;
          const workerId = row.producer_principal_id ?? row.assigned_principal_id ?? settlerId;

          const openResRes = await this.#pool.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.reservation
             WHERE company_id = $1
               AND envelope_id = $2
               AND step_id = $3
               AND status = 'HELD'
             ORDER BY created_at DESC
             LIMIT 1`,
            [cid, targetEnvelopeId, row.step_id],
          );
          const openReservationId = openResRes.rows[0]?.id ?? null;

          await this.#settleUnbilledStepDelta({
            companyId: cid,
            taskId: row.task_id,
            stepId: row.step_id,
            workerPrincipalId: toPrincipalId(workerId),
            settlerPrincipalId: toPrincipalId(settlerId),
            envelopeId: targetEnvelopeId,
            reservationId: openReservationId,
            providerAccountId,
            cumulativeIncurredMicroUsd: BigInt(row.recorded_total),
            modelCostMicroUsd: BigInt(row.recorded_model_cost),
            toolCostMicroUsd: BigInt(row.recorded_tool_cost),
            metadata: {
              source: 'durable_usage_reconciliation',
            },
          });
        } catch (err: unknown) {
          errors.push(
            `reconcileUsage(${row.step_id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err: unknown) {
      errors.push(`usage_reconcile_scan: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #executeTick(): Promise<BackgroundTickSummary> {
    const errors: string[] = [];
    let wokenWaits = 0;
    let expiredWaits = 0;
    let promotedTickets = 0;
    let deliveredWebhooks = 0;
    let executedSteps = 0;

    // 0. Durable unsettled usage reconciliation (recover missed post-execution settlements)
    await this.#reconcileUnsettledStepUsage(errors);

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
        const minBillableBudgetMicroUsd = this.#minBillableBudgetMicroUsd();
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
             s.id AS step_id,
             s.step_key,
             s.title AS step_title,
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
                         AND e_bound.free >= $3::bigint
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
                         AND e_fallback.free >= $3::bigint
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
            minBillableBudgetMicroUsd.toString(),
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
    const minBillableBudgetMicroUsd = this.#minBillableBudgetMicroUsd();
    let targetEnvelopeId = candidate.step_envelope_id ?? candidate.task_envelope_id;
    if (targetEnvelopeId === null) {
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
        [cid, minBillableBudgetMicroUsd.toString()],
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

    // Fail closed for billable non-T0 execution when budget envelope/settler is unavailable, frozen, closed, or below profile estimate
    if (candidate.execution_tier !== 'T0') {
      if (
        targetEnvelopeId === null ||
        settlerPrincipalId === undefined ||
        envelopeBlocked ||
        availableFreeMicroUsd < minBillableBudgetMicroUsd
      ) {
        return false;
      }
    }

    const alreadySettledMicroUsd = await this.#getAlreadySettledStepCost(cid, candidate.step_id);
    const remainingBudgetMicroUsd: MicroUsd = nonNegativeMicroUsd(
      availableFreeMicroUsd + alreadySettledMicroUsd,
    );

    // Reserve budget before billable non-T0 execution so normal usage settles against held capacity without freezing the envelope
    let activeReservationId: string | null = null;
    let reserverPrincipalId: PrincipalId | null = null;
    if (
      candidate.execution_tier !== 'T0' &&
      targetEnvelopeId !== null &&
      settlerPrincipalId !== undefined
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
      if (reserverRes.rows[0] !== undefined) {
        reserverPrincipalId = toPrincipalId(reserverRes.rows[0].id);
        const reserveRes = await reserveBudget(this.#bus, {
          companyId: cid,
          actorPrincipalId: reserverPrincipalId,
          idempotencyKey: `bg-reserve:${candidate.step_id}:${randomUUID()}`,
          envelopeId: toEnvelopeId(targetEnvelopeId),
          amountMicroUsd: nonNegativeMicroUsd(minBillableBudgetMicroUsd),
          principalId: workerPrincipalId,
          taskId: toTaskId(candidate.task_id),
          stepId: toStepId(candidate.step_id),
        });
        activeReservationId = reserveRes.result.reservationId;
      }
    }

    const profiles = this.#buildProfileCandidates();
    const kernelPort = createKernelRuntimePort({
      bus: this.#bus,
      ...(reconcilerPrincipalId !== undefined
        ? { defaultReconcilerPrincipalId: reconcilerPrincipalId }
        : {}),
    });
    const harness = new AgentHarness({
      kernel: kernelPort,
      modelGateway: this.#modelGateway ?? buildUnavailableModelGateway(),
      mcpGateway: this.#mcpGateway,
      artifactStore: this.#artifactStore,
    });

    let settledDelta = 0n;
    try {
      const execOutcome = await harness.executeStep({
        companyId: cid,
        actorPrincipalId: workerPrincipalId,
        ...(reconcilerPrincipalId !== undefined ? { reconcilerPrincipalId } : {}),
        stepId: toStepId(candidate.step_id),
        providerAccountId,
        constitutionPolicy: 'All external side-effects require deterministic kernel authorization and approval when required.',
        goalAcceptance: candidate.task_goal || candidate.task_title,
        taskContract: `${candidate.task_title} / ${candidate.step_title}`,
        profileCandidates: profiles,
        allowedDataRegions: this.#allowedDataRegions,
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd,
      });

      // Authoritatively settle ONLY the unbilled delta (cumulative - alreadySettled) against active reservation
      const cumulativeIncurred =
        execOutcome.totalModelCostMicroUsd + execOutcome.totalToolCostMicroUsd;
      if (cumulativeIncurred > 0n && targetEnvelopeId !== null && settlerPrincipalId !== undefined) {
        settledDelta = await this.#settleUnbilledStepDelta({
          companyId: cid,
          taskId: candidate.task_id,
          stepId: candidate.step_id,
          workerPrincipalId,
          settlerPrincipalId,
          envelopeId: targetEnvelopeId,
          reservationId: activeReservationId,
          providerAccountId,
          cumulativeIncurredMicroUsd: cumulativeIncurred,
          modelCostMicroUsd: execOutcome.totalModelCostMicroUsd,
          toolCostMicroUsd: execOutcome.totalToolCostMicroUsd,
          metadata: {
            runId: execOutcome.runId,
            outcomeStatus: execOutcome.status,
            modelCalls: execOutcome.modelCalls,
          },
        });
        if (settledDelta > 0n) {
          activeReservationId = null;
        }
      }
    } finally {
      if (activeReservationId !== null && reserverPrincipalId !== null && settledDelta === 0n) {
        await releaseReservation(this.#bus, {
          companyId: cid,
          actorPrincipalId: reserverPrincipalId,
          idempotencyKey: `bg-release:${activeReservationId}`,
          reservationId: activeReservationId,
        }).catch(() => undefined);
      }
    }

    return true;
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
      const caps = this.#modelGateway.describe();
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

    return profiles;
  }
}
