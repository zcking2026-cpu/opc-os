import { createHash, randomUUID } from 'node:crypto';
import type {
  ActionIntentStatus,
  RequestTicketState,
  RunStatus,
  StepStatus,
  TaskStatus,
} from '@opc/domain';

export type ApprovalStatus = 'PENDING' | 'ACTIVE' | 'EXHAUSTED' | 'REVOKED' | 'EXPIRED';
import type {
  LocalArtifactStore,
  McpGatewayPort,
  McpToolCallRequest,
  McpToolCallResult,
  ModelCapabilities,
  ModelGatewayPort,
  ModelMessage,
  ModelTokenUsage,
} from '@opc/gateway';
import {
  OpcError,
  canonicalizeJson,
  microUsd,
  nonNegativeMicroUsd,
  type ActionId,
  type ApprovalId,
  type CompanyId,
  type LeaseId,
  type MicroUsd,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
  type TicketId,
} from '@opc/shared';
import { z } from 'zod';
import {
  assembleEightLayerContext,
  type EpisodicHistoryEntry,
} from './context-assembler.js';
import {
  LoopDetector,
  buildCanonicalActionSignature,
  type LoopDetectorState,
  type LoopReason,
} from './loop-detector.js';
import {
  selectStaticExecutionProfile,
  type DataSensitivity,
  type ExecutionProfileCandidate,
  type ExecutionTier,
} from './profile-router.js';
import {
  formatStructuredRepairPrompt,
  parseStructuredWithRepair,
} from './structured-output.js';

export interface KernelStepCheckpointView {
  readonly checkpointId: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly seqNo: string;
  readonly payload: Record<string, unknown>;
  readonly artifactId: string | null;
  readonly createdAt: string;
}

export interface KernelClaimStepInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly stepId: StepId;
  readonly idempotencyKey: string;
  readonly leaseTtlMs?: number;
  readonly claimMode?: 'execution' | 'pre_claim_setup' | undefined;
  readonly expectedPlanVersion?: number | undefined;
  readonly expectedStepVersion?: number | undefined;
}

export interface KernelClaimStepResult {
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly anchorId: string;
  readonly anchorSequence: string;
  readonly fencingEpoch: number;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly attemptNo: number;
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly expiresAt: string;
  readonly executionTier: ExecutionTier;
  readonly capabilityRef: string | null;
  readonly stepInput: Record<string, unknown>;
  readonly latestCheckpoint: KernelStepCheckpointView | null;
}

export interface KernelLoadCheckpointInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly stepId: StepId;
  readonly runId?: RunId;
}

export interface KernelSaveCheckpointInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly idempotencyKey: string;
  readonly payload: Record<string, unknown>;
  readonly artifactId?: string | null;
}

export interface KernelSaveCheckpointResult {
  readonly checkpointId: string;
  readonly seqNo: string;
  readonly artifactId: string | null;
  readonly createdAt: string;
}

export interface KernelHeartbeatInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly idempotencyKey: string;
  readonly leaseTtlMs?: number;
  readonly markExecutionStarted?: boolean | undefined;
}

export interface KernelHeartbeatResult {
  readonly expiresAt: string;
  readonly lastHeartbeatAt: string;
}

export interface KernelRegisterWaitInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly idempotencyKey: string;
  readonly anchorId: string;
  readonly anchorSequence: string;
  readonly waitKind: 'EVENT' | 'TIMER';
  readonly matchEventType?: string;
  readonly matchCorrelationKey?: string | null;
  readonly deadlineMs?: number;
  readonly deadlineAtIso?: string;
  readonly checkpointPayload?: Record<string, unknown>;
  readonly checkpointArtifactId?: string | null;
}

export interface KernelRegisterWaitResult {
  readonly waitId: string;
  readonly waitState: 'PENDING' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly wokenImmediately: boolean;
  readonly matchedEventId: string | null;
  readonly checkpointId: string | null;
}

export interface KernelSubmitStepResultInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly idempotencyKey: string;
  readonly output?: Record<string, unknown>;
  readonly artifactId?: string | null;
}

export interface KernelSubmitStepResultOutput {
  readonly stepResultId: string;
  readonly verdict: 'PENDING';
  readonly stepStatus: StepStatus;
  readonly taskStatus: TaskStatus;
  readonly artifactId: string | null;
}

export interface KernelRequestGatewaySlotInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId?: TaskId | null;
  readonly stepId?: StepId | null;
  readonly runId?: RunId | null;
  readonly leaseId?: LeaseId | null;
  readonly providerAccountId?: string | null;
  readonly deploymentRef?: string | null;
  readonly requestKind: string;
  readonly requestKey: string;
  readonly payload?: unknown;
  readonly requestedTokens?: number | bigint | string;
  readonly priority?: number;
  readonly requestTimeoutMs?: number;
  readonly dispatchTtlMs?: number;
}

export interface KernelRequestGatewaySlotResult {
  readonly ticketId: TicketId;
  readonly state: RequestTicketState;
  readonly queueSeq: string;
  readonly expiresAtIso: string;
  readonly admittedAtIso: string | null;
  readonly dispatchExpiresAtIso: string | null;
}

export interface KernelMarkTicketHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly ticketId: TicketId;
  readonly expectedStopEpoch?: number;
  readonly leaseId?: LeaseId;
  readonly fencingEpoch?: number;
}

export interface KernelMarkTicketHandoffResult {
  readonly ticketId: TicketId;
  readonly state: RequestTicketState;
}

export interface KernelReleaseOrObserveTicketInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId?: PrincipalId;
  readonly idempotencyKey: string;
  readonly ticketId: TicketId;
  readonly outcome: 'RELEASED' | 'UNKNOWN';
  readonly evidenceRef?: string | null;
}

export interface KernelReleaseOrObserveTicketResult {
  readonly ticketId: TicketId;
  readonly state: RequestTicketState;
}

export interface KernelCancelQueuedTicketInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly ticketId: TicketId;
  readonly reason?: string;
}

export interface KernelCancelQueuedTicketResult {
  readonly ticketId: TicketId;
  readonly state: RequestTicketState;
}

export interface KernelPrepareActionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly targetRef?: string;
  readonly params: Record<string, unknown>;
  readonly reservationId?: string | null;
  readonly estimatedCostMicroUsd?: MicroUsd;
  readonly requiresApproval?: boolean;
}

export interface KernelPrepareActionResult {
  readonly actionIntentId: ActionId;
  readonly status: ActionIntentStatus;
  readonly paramsHash: string;
  readonly requiresApproval: boolean;
  readonly approvalId: ApprovalId | null;
  readonly approvalExpiresAt: string | null;
}

export interface KernelRegisterArtifactInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId: TaskId;
  readonly stepId?: StepId | null;
  readonly runId?: RunId | null;
  readonly leaseId?: LeaseId | null;
  readonly fencingEpoch?: number;
  readonly logicalId: string;
  readonly contentHash: string;
  readonly storageRef: string;
  readonly byteLength: bigint | number | string;
  readonly mediaType?: string;
}

export interface KernelRegisterArtifactResult {
  readonly artifactId: string;
  readonly version: number;
  readonly contentHash: string;
  readonly storageRef: string;
  readonly byteLength: string;
}

export interface KernelSubmitClarificationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly idempotencyKey: string;
  readonly anchorId: string;
  readonly anchorSequence: string;
  readonly threadId?: string | null;
  readonly question: string;
  readonly rationale: string;
  readonly options?: readonly string[];
  readonly requiredMaterials?: readonly string[];
  readonly resumeHint?: string;
  readonly correlationKey?: string | undefined;
  readonly deadlineMs?: number;
  readonly checkpointPayload?: Record<string, unknown>;
  readonly checkpointArtifactId?: string | null;
}

export interface KernelSubmitClarificationResult {
  readonly clarificationId: string;
  readonly waitId: string;
  readonly waitState: 'PENDING' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly correlationKey: string;
  readonly checkpointId: string | null;
}

export interface ExternalActionDispatchRequest {
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly actionIntentId: ActionId;
  readonly dispatchAttemptId: string;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface ExternalActionDispatchReceipt {
  readonly providerAccount: string;
  readonly receiptKey: string;
  readonly evidence?: Record<string, unknown>;
}

export interface ExternalActionAdapterPort {
  dispatch(
    request: ExternalActionDispatchRequest,
    signal?: AbortSignal,
  ): Promise<ExternalActionDispatchReceipt>;
}

export interface KernelGetActionIntentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly actionIntentId: ActionId;
}

export interface KernelActionIntentView {
  readonly actionIntentId: ActionId;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly status: ActionIntentStatus;
  readonly requiresApproval: boolean;
  readonly latestApprovalId: ApprovalId | null;
  readonly latestApprovalStatus: ApprovalStatus | null;
  readonly attempts: readonly {
    readonly dispatchAttemptId: string;
    readonly attemptNo?: number;
    readonly status: string;
    readonly leaseId?: LeaseId | null;
    readonly approvalId?: ApprovalId | null;
  }[];
}

export interface KernelCommitActionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly actionIntentId: ActionId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly approvalId?: ApprovalId | null;
}

export interface KernelCommitActionResult {
  readonly actionIntentId: ActionId;
  readonly dispatchAttemptId: string;
  readonly attemptNo?: number;
  readonly approvalStatus: ApprovalStatus | null;
  readonly intentStatus: ActionIntentStatus;
  readonly replayed: boolean;
}

export interface KernelMarkAttemptHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
}

export interface KernelMarkAttemptHandoffResult {
  readonly dispatchAttemptId: string;
  readonly attemptStatus: string;
  readonly intentStatus: ActionIntentStatus;
  readonly replayed: boolean;
}

export interface KernelRecordAttemptOutcomeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string;
  readonly outcome: 'EFFECT_CONFIRMED' | 'UNKNOWN' | 'NOT_SENT';
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly providerAccount?: string;
  readonly receiptKey?: string;
  readonly evidence?: Record<string, unknown>;
  readonly errorDetail?: string;
}

export interface KernelRecordAttemptOutcomeResult {
  readonly dispatchAttemptId: string;
  readonly attemptStatus: string;
  readonly intentStatus: ActionIntentStatus;
  readonly replayed: boolean;
}

export interface KernelRecordHandedOffAttemptUnknownInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string;
  readonly errorDetail?: string;
}

/**
 * Narrow hexagonal port decoupling `@opc/runtime` from `@opc/kernel` and PostgreSQL.
 */
export interface RuntimeKernelPort {
  claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult>;
  loadLatestCheckpoint(input: KernelLoadCheckpointInput): Promise<KernelStepCheckpointView | null>;
  saveCheckpoint(input: KernelSaveCheckpointInput): Promise<KernelSaveCheckpointResult>;
  registerWait(input: KernelRegisterWaitInput): Promise<KernelRegisterWaitResult>;
  submitStepResult(input: KernelSubmitStepResultInput): Promise<KernelSubmitStepResultOutput>;
  submitClarificationRequest?: (
    input: KernelSubmitClarificationInput,
  ) => Promise<KernelSubmitClarificationResult>;
  requestGatewaySlot(input: KernelRequestGatewaySlotInput): Promise<KernelRequestGatewaySlotResult>;
  markTicketHandoff(input: KernelMarkTicketHandoffInput): Promise<KernelMarkTicketHandoffResult>;
  releaseOrObserveTicket(
    input: KernelReleaseOrObserveTicketInput,
  ): Promise<KernelReleaseOrObserveTicketResult>;
  cancelQueuedTicket?: (
    input: KernelCancelQueuedTicketInput,
  ) => Promise<KernelCancelQueuedTicketResult>;
  prepareAction(input: KernelPrepareActionInput): Promise<KernelPrepareActionResult>;
  getActionIntent?: (input: KernelGetActionIntentInput) => Promise<KernelActionIntentView>;
  commitAction?: (input: KernelCommitActionInput) => Promise<KernelCommitActionResult>;
  markAttemptHandoff?: (
    input: KernelMarkAttemptHandoffInput,
  ) => Promise<KernelMarkAttemptHandoffResult>;
  recordAttemptOutcome?: (
    input: KernelRecordAttemptOutcomeInput,
  ) => Promise<KernelRecordAttemptOutcomeResult>;
  recordHandedOffAttemptUnknown?: (
    input: KernelRecordHandedOffAttemptUnknownInput,
  ) => Promise<KernelRecordAttemptOutcomeResult>;
  registerArtifact(input: KernelRegisterArtifactInput): Promise<KernelRegisterArtifactResult>;
  heartbeat(input: KernelHeartbeatInput): Promise<KernelHeartbeatResult>;
}

/**
 * Strict discriminated union schema enforced for T1–T5 model decisions.
 */
export const ModelDecisionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('call_tool'),
      toolName: z.string().min(1),
      args: z.record(z.unknown()).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('prepare_action'),
      capabilityRef: z.string().min(1),
      businessKey: z.string().min(1),
      targetRef: z.string().min(1).optional(),
      params: z.record(z.unknown()).optional(),
      requiresApproval: z.boolean().optional(),
      estimatedCostMicroUsd: z
        .union([z.string().regex(/^\d+$/), z.number().int().nonnegative()])
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('ask_user'),
      question: z.string().trim().min(1).max(1000),
      rationale: z.string().trim().min(1).max(1000),
      options: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
      requiredMaterials: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
      resumeHint: z.string().trim().min(1).max(400).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('complete'),
      outputText: z.string(),
      summary: z.string().min(1),
    })
    .strict(),
]);

export type ModelDecision = z.infer<typeof ModelDecisionSchema>;

/**
 * Recorded action metadata stored inside checkpoints to prevent duplicate execution across crashes.
 */
export interface RecordedCheckpointAction {
  readonly actionIntentId: ActionId;
  readonly approvalId: ApprovalId | null;
  readonly status: ActionIntentStatus;
  readonly requiresApproval: boolean;
  readonly paramsHash?: string;
  readonly requestParamsHash?: string;
}

/**
 * Recorded deterministic artifact metadata stored inside checkpoints before `submitStepResult`.
 */
export interface RecordedCheckpointArtifact {
  readonly artifactId: string;
  readonly storageRef: string;
  readonly contentHash: string;
  readonly byteLength: number;
}

/**
 * Serializable step execution state persisted inside `opc.checkpoint.payload_json`.
 */
export interface HarnessCheckpointState {
  readonly schemaVersion: 1;
  readonly iteration: number;
  readonly workingState: Record<string, unknown>;
  readonly evidenceRefs: string[];
  readonly episodicHistory: EpisodicHistoryEntry[];
  readonly completedActionKeys: Record<string, RecordedCheckpointAction>;
  readonly loopDetectorState: LoopDetectorState;
  readonly totalModelCostMicroUsd: string;
  readonly totalToolCostMicroUsd: string;
  readonly modelCalls: number;
  readonly pendingQuotaTicketId: TicketId | null;
  readonly pendingQuotaTicketTokens?: number | null;
  readonly submittedArtifact: RecordedCheckpointArtifact | null;
  readonly checkpointSeq: number;
  readonly slotSeq: number;
  readonly heartbeatSeq: number;
}

/**
 * Optional runtime extensions supported by MCP gateways injected into `AgentHarness`.
 */
export interface HarnessMcpGatewayPort extends McpGatewayPort {
  readonly isDeterministicReadOnlyTool?: ((name: string) => boolean) | undefined;
  readonly managesOwnLeaseKeepalive?: ((toolName: string) => boolean) | undefined;
}

export interface HarnessPrepareModelRequestInput {
  readonly requestId: string;
  readonly modelId: string;
  readonly messages: readonly ModelMessage[];
  readonly requestedTokens: number;
  readonly maxOutputTokens: number;
}

export interface HarnessPreparedModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly additionalInputTokens?: number;
}

/**
 * Dependencies injected into `AgentHarness`.
 */
export interface AgentHarnessOptions {
  readonly kernel: RuntimeKernelPort;
  readonly modelGateway: ModelGatewayPort;
  readonly mcpGateway: HarnessMcpGatewayPort;
  readonly artifactStore: LocalArtifactStore;
  readonly actionAdapter?: ExternalActionAdapterPort;
  readonly unattendedActionCapabilities?: ReadonlySet<string> | readonly string[];
  readonly blockUnconfiguredOutboundDispatch?: boolean;
  readonly prepareModelRequest?: (
    input: HarnessPrepareModelRequestInput,
  ) => HarnessPreparedModelRequest;
}

/**
 * Per-step execution inputs for `AgentHarness.executeStep`.
 */
export interface HarnessExecuteStepInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly reconcilerPrincipalId?: PrincipalId;
  readonly stepId: StepId;
  readonly threadId?: string | null;
  readonly claimIdempotencyKey?: string;
  readonly leaseTtlMs?: number;
  readonly expectedPlanVersion?: number | undefined;
  readonly expectedStepVersion?: number | undefined;
  readonly providerAccountId?: string | null;
  readonly constitutionPolicy: string;
  readonly goalAcceptance: string;
  readonly taskContract: string;
  readonly contextWorkingState?: Readonly<Record<string, unknown>>;
  readonly contextEvidenceRefs?: readonly string[];
  readonly scratch?: string;
  readonly profileCandidates: readonly ExecutionProfileCandidate[];
  readonly allowedDataRegions: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly dataSensitivity: DataSensitivity;
  readonly minQualityScore: number;
  readonly maxLatencyMs?: number;
  readonly remainingBudgetMicroUsd: MicroUsd;
  readonly profileSelectionBudgetMicroUsd?: MicroUsd | undefined;
  readonly maxContextTokens?: number;
  readonly outputReserveTokens?: number;
  readonly reasoningEffort?: string | undefined;
  readonly maxIterations?: number;
  readonly maxRepairRetries?: number;
  readonly loopDetectorOptions?: {
    readonly maxIdenticalConsecutive?: number;
    readonly minAlternatingCycles?: number;
  };
  readonly artifactLogicalId?: string;
  readonly signal?: AbortSignal;
  readonly onBeforeExecutionHandoff?: ((claim: KernelClaimStepResult) => Promise<void>) | undefined;
}

/**
 * Discriminated step outcome returned by `AgentHarness.executeStep`.
 */
export type HarnessExecutionResult =
  | {
      readonly status: 'SUBMITTED_FOR_VERIFICATION';
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly artifactId: string;
      readonly storageRef: string;
      readonly contentHash: string;
      readonly stepResultId: string;
      readonly totalModelCostMicroUsd: MicroUsd;
      readonly totalToolCostMicroUsd: MicroUsd;
      readonly modelCalls: number;
      readonly iterationsExecuted: number;
    }
  | {
      readonly status: 'WAITING_QUOTA';
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly ticketId: TicketId;
      readonly waitId: string;
      readonly checkpointId: string;
      readonly totalModelCostMicroUsd: MicroUsd;
      readonly totalToolCostMicroUsd: MicroUsd;
      readonly modelCalls: number;
    }
  | {
      readonly status: 'WAITING_APPROVAL';
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly actionIntentId: ActionId;
      readonly approvalId: ApprovalId | null;
      readonly waitId: string;
      readonly checkpointId: string;
      readonly totalModelCostMicroUsd: MicroUsd;
      readonly totalToolCostMicroUsd: MicroUsd;
      readonly modelCalls: number;
    }
  | {
      readonly status: 'WAITING_CLARIFICATION';
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly clarificationId: string;
      readonly waitId: string;
      readonly correlationKey: string;
      readonly checkpointId: string;
      readonly totalModelCostMicroUsd: MicroUsd;
      readonly totalToolCostMicroUsd: MicroUsd;
      readonly modelCalls: number;
    }
  | {
      readonly status: 'HALTED_LOOP';
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly reason: LoopReason;
      readonly signature: string;
      readonly checkpointId: string;
      readonly totalModelCostMicroUsd: MicroUsd;
      readonly totalToolCostMicroUsd: MicroUsd;
      readonly modelCalls: number;
    }
  | {
      readonly status: 'HALTED_MAX_ITERATIONS';
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly checkpointId: string;
      readonly maxIterations: number;
      readonly totalModelCostMicroUsd: MicroUsd;
      readonly totalToolCostMicroUsd: MicroUsd;
      readonly modelCalls: number;
    }
  | {
      readonly status: 'ABORTED';
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly checkpointId: string;
      readonly totalModelCostMicroUsd: MicroUsd;
      readonly totalToolCostMicroUsd: MicroUsd;
      readonly modelCalls: number;
    };

interface MutableLoopContext {
  readonly input: HarnessExecuteStepInput;
  readonly claim: KernelClaimStepResult;
  readonly loopDetector: LoopDetector;
  readonly modelId: string;
  readonly outputReserveTokens: number;
  readonly supportsJsonMode: boolean;
  readonly reasoningEffort: string | undefined;
  iteration: number;
  workingState: Record<string, unknown>;
  evidenceRefs: string[];
  episodicHistory: EpisodicHistoryEntry[];
  completedActionKeys: Record<string, RecordedCheckpointAction>;
  modelCalls: number;
  totalModelCost: bigint;
  totalToolCost: bigint;
  pendingQuotaTicketId: TicketId | null;
  pendingQuotaTicketTokens: number | null;
  submittedArtifact: RecordedCheckpointArtifact | null;
  checkpointSeq: number;
  slotSeq: number;
  heartbeatSeq: number;
}

type QuotaInvokeOutcome =
  | {
      readonly kind: 'queued';
      readonly ticketId: TicketId;
      readonly expiresAtIso: string;
      readonly reservedTokens: number;
    }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'ok'; readonly text: string };

const DEFAULT_MAX_ITERATIONS = 8;
const DEFAULT_MAX_REPAIR_RETRIES = 2;
const DEFAULT_OUTPUT_RESERVE_TOKENS = 1024;
const REJECTED_OR_TERMINATED_APPROVAL_STATUSES: ReadonlySet<string> = new Set([
  'REVOKED',
  'REJECTED',
  'EXPIRED',
]);
const TERMINAL_TICKET_STATES: ReadonlySet<RequestTicketState> = new Set<RequestTicketState>([
  'RELEASED',
  'CANCELLED',
  'EXPIRED',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function parseMicroUsdField(raw: unknown): bigint {
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  return 0n;
}

function parseOptionalMicroUsd(raw: string | number | undefined): MicroUsd | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return nonNegativeMicroUsd(BigInt(raw));
}

function parseNonNegativeInt(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && Number.isSafeInteger(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return 0;
}

function createInitialCheckpointState(
  loopDetector: LoopDetector,
  stepInput: Record<string, unknown>,
  loadedDbSeqNo = 0,
): HarnessCheckpointState {
  return {
    schemaVersion: 1,
    iteration: 0,
    workingState: { stepInput },
    evidenceRefs: [],
    episodicHistory: [],
    completedActionKeys: {},
    loopDetectorState: loopDetector.exportState(),
    totalModelCostMicroUsd: '0',
    totalToolCostMicroUsd: '0',
    modelCalls: 0,
    pendingQuotaTicketId: null,
    submittedArtifact: null,
    checkpointSeq: loadedDbSeqNo,
    slotSeq: 0,
    heartbeatSeq: 0,
  };
}

function restoreCheckpointState(
  loadedCheckpoint: KernelStepCheckpointView | null,
  loopDetector: LoopDetector,
  stepInput: Record<string, unknown>,
): HarnessCheckpointState {
  const loadedDbSeqNo = parseNonNegativeInt(loadedCheckpoint?.seqNo);
  const rawPayload = loadedCheckpoint?.payload ?? null;
  if (rawPayload === null || rawPayload['schemaVersion'] !== 1) {
    return createInitialCheckpointState(loopDetector, stepInput, loadedDbSeqNo);
  }

  const rawLoopState = rawPayload['loopDetectorState'];
  if (isRecord(rawLoopState)) {
    loopDetector.restoreState(rawLoopState as unknown as LoopDetectorState);
  }

  const rawHistory = Array.isArray(rawPayload['episodicHistory'])
    ? (rawPayload['episodicHistory'] as EpisodicHistoryEntry[]).map((entry) => ({
        role: entry.role,
        content: String(entry.content),
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
      }))
    : [];

  const rawEvidence = Array.isArray(rawPayload['evidenceRefs'])
    ? rawPayload['evidenceRefs'].filter((v): v is string => typeof v === 'string')
    : [];

  const rawWorkingState = isRecord(rawPayload['workingState'])
    ? structuredClone(rawPayload['workingState'])
    : { stepInput };

  const rawCompletedActions = isRecord(rawPayload['completedActionKeys'])
    ? (structuredClone(rawPayload['completedActionKeys']) as Record<
        string,
        RecordedCheckpointAction
      >)
    : {};

  const rawSubmitted = isRecord(rawPayload['submittedArtifact'])
    ? (structuredClone(rawPayload['submittedArtifact']) as unknown as RecordedCheckpointArtifact)
    : null;

  const iteration =
    typeof rawPayload['iteration'] === 'number' &&
    Number.isInteger(rawPayload['iteration']) &&
    rawPayload['iteration'] >= 0
      ? rawPayload['iteration']
      : 0;

  const modelCalls =
    typeof rawPayload['modelCalls'] === 'number' &&
    Number.isInteger(rawPayload['modelCalls']) &&
    rawPayload['modelCalls'] >= 0
      ? rawPayload['modelCalls']
      : 0;

  const pendingQuotaTicketId =
    typeof rawPayload['pendingQuotaTicketId'] === 'string'
      ? (rawPayload['pendingQuotaTicketId'] as TicketId)
      : null;

  const rawPendingTokens = rawPayload['pendingQuotaTicketTokens'];
  const pendingQuotaTicketTokens =
    typeof rawPendingTokens === 'number' &&
    Number.isInteger(rawPendingTokens) &&
    rawPendingTokens >= 0
      ? rawPendingTokens
      : null;

  return {
    schemaVersion: 1,
    iteration,
    workingState: rawWorkingState,
    evidenceRefs: rawEvidence,
    episodicHistory: rawHistory,
    completedActionKeys: rawCompletedActions,
    loopDetectorState: loopDetector.exportState(),
    totalModelCostMicroUsd: parseMicroUsdField(rawPayload['totalModelCostMicroUsd']).toString(),
    totalToolCostMicroUsd: parseMicroUsdField(rawPayload['totalToolCostMicroUsd']).toString(),
    modelCalls,
    pendingQuotaTicketId,
    pendingQuotaTicketTokens,
    submittedArtifact: rawSubmitted,
    checkpointSeq: Math.max(loadedDbSeqNo, parseNonNegativeInt(rawPayload['checkpointSeq'])),
    slotSeq: parseNonNegativeInt(rawPayload['slotSeq']),
    heartbeatSeq: parseNonNegativeInt(rawPayload['heartbeatSeq']),
  };
}

function resolveT0ToolRequest(claim: KernelClaimStepResult): {
  readonly toolName: string;
  readonly toolArgs: Readonly<Record<string, unknown>>;
} {
  const stepToolName = claim.stepInput['toolName'];
  const toolName =
    claim.capabilityRef !== null && claim.capabilityRef.trim().length > 0
      ? claim.capabilityRef.trim()
      : typeof stepToolName === 'string' && stepToolName.trim().length > 0
        ? stepToolName.trim()
        : null;

  if (toolName === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'T0 step requires capabilityRef or stepInput.toolName',
      { stepId: claim.stepId },
    );
  }

  const nestedArgs = claim.stepInput['arguments'];
  if (isRecord(nestedArgs)) {
    return { toolName, toolArgs: nestedArgs };
  }
  const { toolName: _ignoredToolName, ...restArgs } = claim.stepInput;
  return { toolName, toolArgs: restArgs };
}

function computePrepareActionParamsHash(
  decision: Extract<ModelDecision, { readonly type: 'prepare_action' }>,
): string {
  const rawParams = decision.params ?? {};
  const normalizedParams: Record<string, unknown> =
    decision.targetRef !== undefined && rawParams['targetRef'] === undefined
      ? { ...rawParams, targetRef: decision.targetRef }
      : rawParams;
  return createHash('sha256').update(canonicalizeJson(normalizedParams), 'utf8').digest('hex');
}

function normalizeUnattendedActionCapabilities(
  raw: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> {
  if (raw === undefined) {
    return new Set();
  }
  const normalized = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      normalized.add(trimmed);
    }
  }
  return normalized;
}

/**
 * Trustworthy step execution harness bridging `@opc/gateway` ports and `@opc/kernel` via `RuntimeKernelPort`.
 * Enforces T0 zero-LLM determinism, 8-layer context assembly, bounded repair, loop detection,
 * gateway concurrency tickets, durable waits, and checkpoint crash recovery.
 */
export class AgentHarness {
  readonly #kernel: RuntimeKernelPort;
  readonly #modelGateway: ModelGatewayPort;
  readonly #mcpGateway: HarnessMcpGatewayPort;
  readonly #artifactStore: LocalArtifactStore;
  readonly #actionAdapter: ExternalActionAdapterPort | undefined;
  readonly #unattendedActionCapabilities: ReadonlySet<string>;
  readonly #blockUnconfiguredOutboundDispatch: boolean;
  readonly #prepareModelRequest: AgentHarnessOptions['prepareModelRequest'];

  constructor(deps: AgentHarnessOptions) {
    this.#kernel = deps.kernel;
    this.#modelGateway = deps.modelGateway;
    this.#mcpGateway = deps.mcpGateway;
    this.#artifactStore = deps.artifactStore;
    this.#actionAdapter = deps.actionAdapter;
    this.#unattendedActionCapabilities = normalizeUnattendedActionCapabilities(
      deps.unattendedActionCapabilities,
    );
    this.#blockUnconfiguredOutboundDispatch = deps.blockUnconfiguredOutboundDispatch ?? false;
    this.#prepareModelRequest = deps.prepareModelRequest;
  }

  #isUnattendedActionAllowed(capabilityRef: string): boolean {
    return this.#unattendedActionCapabilities.has(capabilityRef.trim());
  }

  #buildLiveModelCapabilitiesMap(): ReadonlyMap<string, ModelCapabilities> {
    const descriptors = this.#modelGateway.listModels?.() ?? [this.#modelGateway.describe()];
    const byId = new Map<string, ModelCapabilities>();
    for (const descriptor of descriptors) {
      if (!byId.has(descriptor.modelId)) {
        byId.set(descriptor.modelId, descriptor);
      }
    }
    return byId;
  }

  #resolveLiveModelCapabilities(selectedModelId: string): ModelCapabilities {
    const liveModelCapsById = this.#buildLiveModelCapabilitiesMap();
    const liveCaps = liveModelCapsById.get(selectedModelId);
    if (liveCaps === undefined) {
      throw new OpcError('VALIDATION_ERROR', 'NO_FEASIBLE_PROFILE', {
        modelId: selectedModelId,
        reason: 'Selected profile modelId has no matching live model descriptor',
      });
    }
    return liveCaps;
  }

  #alignCandidatesWithLiveModels(
    candidates: readonly ExecutionProfileCandidate[],
  ): readonly ExecutionProfileCandidate[] {
    const liveModelCapsById = this.#buildLiveModelCapabilitiesMap();
    const aligned: ExecutionProfileCandidate[] = [];
    for (const candidate of candidates) {
      if (candidate.modelId === null) {
        aligned.push(candidate);
        continue;
      }
      const liveCaps = liveModelCapsById.get(candidate.modelId);
      if (liveCaps === undefined) {
        continue;
      }
      aligned.push({
        ...candidate,
        capabilities: candidate.capabilities.filter((cap) => {
          if (cap === 'json_mode') {
            return liveCaps.supportsJsonMode === true;
          }
          if (cap === 'tool_calls') {
            return liveCaps.supportsToolCalls === true;
          }
          return true;
        }),
      });
    }
    return aligned;
  }

  async executeStep(input: HarnessExecuteStepInput): Promise<HarnessExecutionResult> {
    const claimIdempotencyKey =
      input.claimIdempotencyKey ?? `claim:${input.stepId}:${randomUUID()}`;
    const claim = await this.#kernel.claimStep({
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      stepId: input.stepId,
      idempotencyKey: claimIdempotencyKey,
      ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
      ...(input.expectedPlanVersion !== undefined
        ? { expectedPlanVersion: input.expectedPlanVersion }
        : {}),
      ...(input.expectedStepVersion !== undefined
        ? { expectedStepVersion: input.expectedStepVersion }
        : {}),
    });

    const loadedCheckpoint =
      (await this.#kernel.loadLatestCheckpoint({
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: claim.stepId,
        runId: claim.runId,
      })) ?? claim.latestCheckpoint;

    const loopDetector = new LoopDetector(input.loopDetectorOptions);
    const checkpointState = restoreCheckpointState(
      loadedCheckpoint,
      loopDetector,
      claim.stepInput,
    );

    const effectiveCandidates =
      claim.executionTier === 'T0'
        ? input.profileCandidates
        : this.#alignCandidatesWithLiveModels(input.profileCandidates);

    const profileSelection = selectStaticExecutionProfile({
      requiredTier: claim.executionTier,
      candidates: effectiveCandidates,
      allowedDataRegions: input.allowedDataRegions,
      ...(input.requiredCapabilities !== undefined
        ? { requiredCapabilities: input.requiredCapabilities }
        : {}),
      dataSensitivity: input.dataSensitivity,
      minQualityScore: input.minQualityScore,
      ...(input.maxLatencyMs !== undefined ? { maxLatencyMs: input.maxLatencyMs } : {}),
      remainingBudgetMicroUsd:
        input.profileSelectionBudgetMicroUsd ?? input.remainingBudgetMicroUsd,
    });

    let executionHandoffCompleted = false;
    const invokeExecutionHandoffOnce = async (claimed: KernelClaimStepResult): Promise<void> => {
      if (executionHandoffCompleted) {
        return;
      }
      executionHandoffCompleted = true;
      await input.onBeforeExecutionHandoff?.(claimed);
    };

    if (claim.executionTier === 'T0') {
      return await this.#executeT0Step(input, claim, checkpointState, invokeExecutionHandoffOnce);
    }

    const selectedModelId = profileSelection.profile.modelId!;
    const selectedModelCaps = this.#resolveLiveModelCapabilities(selectedModelId);
    await invokeExecutionHandoffOnce(claim);

    return await this.#executeModelLoopStep(
      input,
      claim,
      checkpointState,
      loopDetector,
      selectedModelId,
      selectedModelCaps,
    );
  }

  async #executeT0Step(
    input: HarnessExecuteStepInput,
    claim: KernelClaimStepResult,
    checkpointState: HarnessCheckpointState,
    onBeforeExecutionHandoff: (claim: KernelClaimStepResult) => Promise<void>,
  ): Promise<HarnessExecutionResult> {
    const { toolName, toolArgs } = resolveT0ToolRequest(claim);
    const tools = await this.#mcpGateway.listTools();
    const descriptor = tools.find((tool) => tool.name === toolName);
    if (descriptor === undefined) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        `Deterministic T0 tool "${toolName}" is not registered`,
        { stepId: claim.stepId, toolName },
      );
    }
    if (descriptor.riskTier !== 'T0' || descriptor.idempotent !== true) {
      throw new OpcError(
        'FORBIDDEN',
        `Tool "${toolName}" is not eligible for deterministic T0 execution`,
        {
          stepId: claim.stepId,
          toolName,
          riskTier: descriptor.riskTier,
          idempotent: descriptor.idempotent,
        },
      );
    }
    if (
      typeof this.#mcpGateway.isDeterministicReadOnlyTool === 'function' &&
      !this.#mcpGateway.isDeterministicReadOnlyTool(toolName)
    ) {
      throw new OpcError(
        'FORBIDDEN',
        `Tool "${toolName}" is not a deterministic read-only T0 tool`,
        { stepId: claim.stepId, toolName },
      );
    }

    await onBeforeExecutionHandoff(claim);

    const logicalId = input.artifactLogicalId ?? `step-${claim.stepId}-output`;
    let totalToolCost = BigInt(checkpointState.totalToolCostMicroUsd);
    const totalModelCost = BigInt(checkpointState.totalModelCostMicroUsd);
    let t0HeartbeatSeq = checkpointState.heartbeatSeq;

    let artifactInfo = checkpointState.submittedArtifact;
    let toolOutputRecord: Record<string, unknown> = isRecord(
      checkpointState.workingState['t0Output'],
    )
      ? checkpointState.workingState['t0Output']
      : {};

    if (artifactInfo === null) {
      const toolResult = await this.#callMcpToolWithKeepalive(
        {
          input,
          claim,
          nextHeartbeatSeq: () => {
            t0HeartbeatSeq += 1;
            return t0HeartbeatSeq;
          },
        },
        {
          callId: `t0:${claim.stepId}:${claim.runId}:${claim.fencingEpoch}`,
          toolName,
          arguments: toolArgs,
          idempotencyKey: `mcp:${claim.stepId}:${claim.runId}:${claim.fencingEpoch}`,
        },
      );

      if (toolResult.isError) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Deterministic T0 tool "${toolName}" returned an error`,
          { stepId: claim.stepId, toolName, output: toolResult.output },
        );
      }

      if (toolResult.costMicroUsd !== undefined) {
        totalToolCost += toolResult.costMicroUsd;
      }

      toolOutputRecord = { ...toolResult.output };
      const serializedBytes = canonicalizeJson(toolResult.output);
      const stored = await this.#artifactStore.writeContent({
        companyId: input.companyId,
        logicalId,
        bytes: serializedBytes,
      });

      const registered = await this.#kernel.registerArtifact({
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `art:${claim.stepId}:${claim.runId}:${claim.fencingEpoch}:${logicalId}`,
        taskId: claim.taskId,
        stepId: claim.stepId,
        runId: claim.runId,
        leaseId: claim.leaseId,
        fencingEpoch: claim.fencingEpoch,
        logicalId,
        contentHash: stored.contentHash,
        storageRef: stored.storageRef,
        byteLength: stored.byteLength,
        mediaType: 'application/json',
      });

      artifactInfo = {
        artifactId: registered.artifactId,
        storageRef: stored.storageRef,
        contentHash: stored.contentHash,
        byteLength: stored.byteLength,
      };
    }

    const submitted = await this.#kernel.submitStepResult({
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      taskId: claim.taskId,
      stepId: claim.stepId,
      runId: claim.runId,
      leaseId: claim.leaseId,
      fencingEpoch: claim.fencingEpoch,
      idempotencyKey: `submit:${claim.stepId}:${claim.runId}:${claim.fencingEpoch}`,
      output: {
        tier: 'T0',
        toolName,
        result: toolOutputRecord,
      },
      artifactId: artifactInfo.artifactId,
    });

    return {
      status: 'SUBMITTED_FOR_VERIFICATION',
      taskId: claim.taskId,
      stepId: claim.stepId,
      runId: claim.runId,
      leaseId: claim.leaseId,
      artifactId: artifactInfo.artifactId,
      storageRef: artifactInfo.storageRef,
      contentHash: artifactInfo.contentHash,
      stepResultId: submitted.stepResultId,
      totalModelCostMicroUsd: microUsd(totalModelCost),
      totalToolCostMicroUsd: microUsd(totalToolCost),
      modelCalls: checkpointState.modelCalls,
      iterationsExecuted: 1,
    };
  }

  #buildCheckpointPayload(ctx: MutableLoopContext): Record<string, unknown> {
    return {
      schemaVersion: 1,
      iteration: ctx.iteration,
      workingState: ctx.workingState,
      evidenceRefs: ctx.evidenceRefs,
      episodicHistory: ctx.episodicHistory,
      completedActionKeys: ctx.completedActionKeys,
      loopDetectorState: ctx.loopDetector.exportState(),
      totalModelCostMicroUsd: ctx.totalModelCost.toString(),
      totalToolCostMicroUsd: ctx.totalToolCost.toString(),
      modelCalls: ctx.modelCalls,
      pendingQuotaTicketId: ctx.pendingQuotaTicketId,
      pendingQuotaTicketTokens: ctx.pendingQuotaTicketTokens,
      submittedArtifact: ctx.submittedArtifact,
      checkpointSeq: ctx.checkpointSeq,
      slotSeq: ctx.slotSeq,
      heartbeatSeq: ctx.heartbeatSeq,
    };
  }

  async #persistLoopCheckpoint(ctx: MutableLoopContext): Promise<string> {
    ctx.checkpointSeq += 1;
    const saved = await this.#kernel.saveCheckpoint({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
      idempotencyKey: `cp:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:${ctx.checkpointSeq}`,
      payload: this.#buildCheckpointPayload(ctx),
    });
    return saved.checkpointId;
  }

  async #withLeaseKeepalive<T>(
    params: {
      readonly input: HarnessExecuteStepInput;
      readonly claim: KernelClaimStepResult;
      readonly nextHeartbeatSeq: () => number;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const effectiveLeaseTtlMs = params.input.leaseTtlMs ?? 30_000;
    // Preserve short-TTL crash-expiry semantics (e.g. leaseTtlMs < 3_000 in tests).
    if (effectiveLeaseTtlMs < 3_000) {
      return await fn();
    }

    const intervalMs = Math.max(1_000, Math.floor(effectiveLeaseTtlMs / 3));
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: Promise<void> | null = null;

    const scheduleNext = (): void => {
      if (stopped || params.input.signal?.aborted) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (stopped || params.input.signal?.aborted) {
          return;
        }
        const seq = params.nextHeartbeatSeq();
        const hbPromise = this.#kernel
          .heartbeat({
            companyId: params.input.companyId,
            actorPrincipalId: params.input.actorPrincipalId,
            taskId: params.claim.taskId,
            stepId: params.claim.stepId,
            runId: params.claim.runId,
            leaseId: params.claim.leaseId,
            fencingEpoch: params.claim.fencingEpoch,
            idempotencyKey: `hb:${params.claim.stepId}:${params.claim.runId}:${params.claim.fencingEpoch}:${seq}`,
            ...(params.input.leaseTtlMs !== undefined
              ? { leaseTtlMs: params.input.leaseTtlMs }
              : {}),
          })
          .then(() => undefined)
          .catch((err: unknown) => {
            if (
              err instanceof OpcError &&
              (err.code === 'FENCING_EPOCH_STALE' ||
                err.code === 'COMPANY_STOPPED' ||
                err.code === 'INVALID_STATE_TRANSITION')
            ) {
              stopped = true;
            }
          })
          .finally(() => {
            if (inFlight === hbPromise) {
              inFlight = null;
            }
            scheduleNext();
          });
        inFlight = hbPromise;
      }, intervalMs);
      timer.unref?.();
    };

    scheduleNext();
    try {
      return await fn();
    } finally {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight !== null) {
        await inFlight;
      }
    }
  }

  async #callMcpToolWithKeepalive(
    params: {
      readonly input: HarnessExecuteStepInput;
      readonly claim: KernelClaimStepResult;
      readonly nextHeartbeatSeq: () => number;
    },
    req: McpToolCallRequest,
  ): Promise<McpToolCallResult> {
    if (this.#mcpGateway.managesOwnLeaseKeepalive?.(req.toolName) === true) {
      return await this.#mcpGateway.callTool(req, params.input.signal);
    }
    return await this.#withLeaseKeepalive(params, () =>
      this.#mcpGateway.callTool(req, params.input.signal),
    );
  }

  async #assertWithinLoopBudget(ctx: MutableLoopContext): Promise<void> {
    const budget = ctx.input.remainingBudgetMicroUsd;
    const spent = ctx.totalModelCost + ctx.totalToolCost;
    const exhaustedForNextCall = spent >= budget;
    if (exhaustedForNextCall) {
      await this.#persistLoopCheckpoint(ctx);
      throw new OpcError('BUDGET_EXCEEDED', 'Step execution exceeded remainingBudgetMicroUsd', {
        stepId: ctx.claim.stepId,
        spentMicroUsd: spent.toString(),
        remainingBudgetMicroUsd: budget.toString(),
      });
    }
  }

  async #cancelUndersizedPromotedTicket(
    ctx: MutableLoopContext,
    ticketId: TicketId,
    requestId: string,
  ): Promise<void> {
    const cancelQueuedTicket = this.#kernel.cancelQueuedTicket;
    if (cancelQueuedTicket === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'RuntimeKernelPort.cancelQueuedTicket is required to cancel an undersized pre-handoff quota ticket before re-admission',
        { ticketId, requestId },
      );
    }

    let observedState: RequestTicketState | null = null;
    let confirmedTerminal = false;
    try {
      const cancelResult = await cancelQueuedTicket({
        companyId: ctx.input.companyId,
        actorPrincipalId: ctx.input.actorPrincipalId,
        idempotencyKey: `cancel:${ticketId}:rebound:${ctx.claim.fencingEpoch}:${ctx.slotSeq}`,
        ticketId,
        reason: `model-rebound:${requestId}`,
      });
      observedState = cancelResult.state;
      confirmedTerminal =
        cancelResult.ticketId === ticketId && TERMINAL_TICKET_STATES.has(cancelResult.state);
    } catch (err: unknown) {
      const detailsTicketId = err instanceof OpcError ? err.details?.['ticketId'] : undefined;
      const stateFromDetails =
        err instanceof OpcError &&
        err.code === 'INVALID_STATE_TRANSITION' &&
        (detailsTicketId === undefined || detailsTicketId === ticketId) &&
        typeof err.details?.['state'] === 'string'
          ? (err.details['state'] as RequestTicketState)
          : null;
      if (stateFromDetails !== null && TERMINAL_TICKET_STATES.has(stateFromDetails)) {
        observedState = stateFromDetails;
        confirmedTerminal = true;
      } else {
        throw err;
      }
    }

    if (!confirmedTerminal) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Cannot re-admit undersized quota ticket ${ticketId}; expected terminal state after cancellation, got ${observedState ?? 'UNKNOWN'}`,
        { ticketId, state: observedState },
      );
    }
  }

  async #cancelUnstartedReservedTicket(
    ctx: MutableLoopContext,
    ticketId: TicketId,
    reason: string,
  ): Promise<void> {
    const cancelQueuedTicket = this.#kernel.cancelQueuedTicket;
    if (cancelQueuedTicket === undefined) {
      return;
    }

    try {
      await cancelQueuedTicket({
        companyId: ctx.input.companyId,
        actorPrincipalId: ctx.input.actorPrincipalId,
        idempotencyKey: `cancel:${ticketId}:handoff-failed:${ctx.claim.fencingEpoch}:${ctx.slotSeq}`,
        ticketId,
        reason,
      });
    } catch {
      // Best-effort pre-dispatch cleanup: never mask or replace the original
      // markTicketHandoff error even if cancellation fails transiently or is denied.
    }
  }

  async #invokeModelWithQuota(
    ctx: MutableLoopContext,
    messages: readonly ModelMessage[],
    snapshotHash: string,
    requestedTokens: number,
  ): Promise<QuotaInvokeOutcome> {
    await this.#assertWithinLoopBudget(ctx);

    ctx.slotSeq += 1;
    const requestId = `req:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:${ctx.iteration}:${ctx.slotSeq}`;
    let effectiveMessages = messages;
    let effectiveRequestedTokens = requestedTokens;
    if (this.#prepareModelRequest !== undefined) {
      const prepared = this.#prepareModelRequest({
        requestId,
        modelId: ctx.modelId,
        messages,
        requestedTokens,
        maxOutputTokens: ctx.outputReserveTokens,
      });
      effectiveMessages = prepared.messages;
      const extraTokens = prepared.additionalInputTokens ?? 0;
      if (!Number.isInteger(extraTokens) || extraTokens < 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'prepareModelRequest.additionalInputTokens must be a non-negative integer',
          { requestId, additionalInputTokens: extraTokens },
        );
      }
      effectiveRequestedTokens = requestedTokens + extraTokens;
    }

    let activeTicketId: TicketId | null = ctx.pendingQuotaTicketId;
    const promotedTicketTokens = ctx.pendingQuotaTicketTokens;

    const releasePrincipalProps =
      ctx.input.reconcilerPrincipalId !== undefined
        ? { actorPrincipalId: ctx.input.reconcilerPrincipalId }
        : {};

    if (
      activeTicketId !== null &&
      this.#prepareModelRequest !== undefined &&
      (promotedTicketTokens === null || effectiveRequestedTokens > promotedTicketTokens)
    ) {
      await this.#cancelUndersizedPromotedTicket(ctx, activeTicketId, requestId);
      activeTicketId = null;
    }

    ctx.pendingQuotaTicketId = null;
    ctx.pendingQuotaTicketTokens = null;

    if (activeTicketId !== null) {
      try {
        await this.#kernel.markTicketHandoff({
          companyId: ctx.input.companyId,
          actorPrincipalId: ctx.input.actorPrincipalId,
          idempotencyKey: `handoff:${activeTicketId}:${ctx.claim.fencingEpoch}`,
          ticketId: activeTicketId,
          expectedStopEpoch: ctx.claim.stopEpoch,
          leaseId: ctx.claim.leaseId,
          fencingEpoch: ctx.claim.fencingEpoch,
        });
      } catch (err: unknown) {
        if (
          err instanceof OpcError &&
          (err.code === 'INVALID_STATE_TRANSITION' || err.code === 'NOT_FOUND_OR_FORBIDDEN')
        ) {
          // Promoted ticket expired or is no longer present; fall back to a fresh gateway slot.
          activeTicketId = null;
        } else {
          await this.#cancelUnstartedReservedTicket(
            ctx,
            activeTicketId,
            `handoff-failed:${requestId}`,
          );
          throw err;
        }
      }
    }

    if (activeTicketId === null) {
      const slot = await this.#kernel.requestGatewaySlot({
        companyId: ctx.input.companyId,
        actorPrincipalId: ctx.input.actorPrincipalId,
        idempotencyKey: `slot:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:${ctx.iteration}:${ctx.slotSeq}`,
        taskId: ctx.claim.taskId,
        stepId: ctx.claim.stepId,
        runId: ctx.claim.runId,
        ...(ctx.input.providerAccountId !== undefined
          ? { providerAccountId: ctx.input.providerAccountId }
          : {}),
        deploymentRef: ctx.modelId,
        requestKind: 'model.invoke',
        requestKey: requestId,
        payload: { snapshotHash, modelId: ctx.modelId },
        requestedTokens: effectiveRequestedTokens,
      });

      if (slot.state === 'QUEUED') {
        return {
          kind: 'queued',
          ticketId: slot.ticketId,
          expiresAtIso: slot.expiresAtIso,
          reservedTokens: effectiveRequestedTokens,
        };
      }
      if (slot.state !== 'RESERVED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Unexpected gateway ticket state ${slot.state}`,
          { ticketId: slot.ticketId, state: slot.state },
        );
      }

      activeTicketId = slot.ticketId;
      try {
        await this.#kernel.markTicketHandoff({
          companyId: ctx.input.companyId,
          actorPrincipalId: ctx.input.actorPrincipalId,
          idempotencyKey: `handoff:${activeTicketId}:${ctx.claim.fencingEpoch}`,
          ticketId: activeTicketId,
          expectedStopEpoch: ctx.claim.stopEpoch,
          leaseId: ctx.claim.leaseId,
          fencingEpoch: ctx.claim.fencingEpoch,
        });
      } catch (err: unknown) {
        await this.#cancelUnstartedReservedTicket(
          ctx,
          activeTicketId,
          `handoff-failed:${requestId}`,
        );
        throw err;
      }
    }

    let collectedText = '';
    let latestUsage: ModelTokenUsage | undefined;

    try {
      await this.#withLeaseKeepalive(
        {
          input: ctx.input,
          claim: ctx.claim,
          nextHeartbeatSeq: () => {
            ctx.heartbeatSeq += 1;
            return ctx.heartbeatSeq;
          },
        },
        async () => {
          for await (const event of this.#modelGateway.invokeStream(
            {
              requestId,
              model: ctx.modelId,
              messages: effectiveMessages,
              maxOutputTokens: ctx.outputReserveTokens,
              responseFormat: { type: ctx.supportsJsonMode ? 'json_object' : 'text' },
              ...(ctx.reasoningEffort !== undefined
                ? { reasoningEffort: ctx.reasoningEffort }
                : {}),
              metadata: {
                companyId: ctx.input.companyId,
                taskId: ctx.claim.taskId,
                stepId: ctx.claim.stepId,
                runId: ctx.claim.runId,
              },
            },
            ctx.input.signal,
          )) {
            if (event.type === 'chunk') {
              collectedText += event.delta;
            } else if (event.type === 'usage') {
              latestUsage = event.usage;
            } else if (event.type === 'done') {
              collectedText = event.fullText;
              latestUsage = event.usage;
            }
          }
        },
      );
    } catch (err: unknown) {
      if (isAbortError(err) || ctx.input.signal?.aborted) {
        await this.#kernel
          .releaseOrObserveTicket({
            companyId: ctx.input.companyId,
            ...releasePrincipalProps,
            idempotencyKey: `release:${activeTicketId}:UNKNOWN:abort`,
            ticketId: activeTicketId,
            outcome: 'UNKNOWN',
            evidenceRef: `model-aborted:${requestId}`,
          })
          .catch(() => undefined);
        return { kind: 'aborted' };
      }

      if (err instanceof OpcError && err.code === 'UNKNOWN_EXTERNAL_EFFECT') {
        await this.#kernel.releaseOrObserveTicket({
          companyId: ctx.input.companyId,
          ...releasePrincipalProps,
          idempotencyKey: `release:${activeTicketId}:UNKNOWN`,
          ticketId: activeTicketId,
          outcome: 'UNKNOWN',
          evidenceRef: `model-unknown:${requestId}`,
        });
        await this.#persistLoopCheckpoint(ctx);
        throw err;
      }

      const errCode = err instanceof OpcError ? err.code : 'ERROR';
      await this.#kernel
        .releaseOrObserveTicket({
          companyId: ctx.input.companyId,
          ...releasePrincipalProps,
          idempotencyKey: `release:${activeTicketId}:RELEASED:err`,
          ticketId: activeTicketId,
          outcome: 'RELEASED',
          evidenceRef: `model-rejected:${errCode}:${requestId}`,
        })
        .catch(() => undefined);
      await this.#persistLoopCheckpoint(ctx).catch(() => undefined);
      throw err;
    }

    ctx.modelCalls += 1;
    if (latestUsage !== undefined) {
      ctx.totalModelCost += latestUsage.costMicroUsd;
    }

    await this.#kernel.releaseOrObserveTicket({
      companyId: ctx.input.companyId,
      ...releasePrincipalProps,
      idempotencyKey: `release:${activeTicketId}:RELEASED`,
      ticketId: activeTicketId,
      outcome: 'RELEASED',
      evidenceRef: `model-request:${requestId}`,
    });

    return { kind: 'ok', text: collectedText };
  }

  async #parkForQuotaWait(
    ctx: MutableLoopContext,
    ticketId: TicketId,
    expiresAtIso: string,
    reservedTokens: number,
  ): Promise<HarnessExecutionResult> {
    ctx.pendingQuotaTicketId = ticketId;
    ctx.pendingQuotaTicketTokens = reservedTokens;
    const checkpointId = await this.#persistLoopCheckpoint(ctx);
    const waitRes = await this.#kernel.registerWait({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
      idempotencyKey: `wait:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:quota:${ticketId}`,
      anchorId: ctx.claim.anchorId,
      anchorSequence: ctx.claim.anchorSequence,
      waitKind: 'EVENT',
      matchEventType: 'quota.request_ready',
      matchCorrelationKey: ticketId,
      ...(expiresAtIso.trim().length > 0 ? { deadlineAtIso: expiresAtIso } : {}),
    });

    return {
      status: 'WAITING_QUOTA',
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      ticketId,
      waitId: waitRes.waitId,
      checkpointId,
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
    };
  }

  async #buildHaltedLoopResult(
    ctx: MutableLoopContext,
    reason: LoopReason,
    signature: string,
  ): Promise<HarnessExecutionResult> {
    const checkpointId = await this.#persistLoopCheckpoint(ctx);
    return {
      status: 'HALTED_LOOP',
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      reason,
      signature,
      checkpointId,
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
    };
  }

  async #handleToolCallDecision(
    ctx: MutableLoopContext,
    decision: Extract<ModelDecision, { readonly type: 'call_tool' }>,
  ): Promise<HarnessExecutionResult | null> {
    const toolArgs = decision.args ?? {};
    const signature = buildCanonicalActionSignature({
      kind: 'call_tool',
      tool: decision.toolName,
      args: toolArgs,
    });
    const loopCheck = ctx.loopDetector.record(signature);
    if (loopCheck.looped) {
      return await this.#buildHaltedLoopResult(ctx, loopCheck.reason!, signature);
    }

    const callId = `tool:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:${ctx.iteration}`;
    let toolResult: McpToolCallResult;
    try {
      toolResult = await this.#callMcpToolWithKeepalive(
        {
          input: ctx.input,
          claim: ctx.claim,
          nextHeartbeatSeq: () => {
            ctx.heartbeatSeq += 1;
            return ctx.heartbeatSeq;
          },
        },
        {
          callId,
          toolName: decision.toolName,
          arguments: toolArgs,
          idempotencyKey: callId,
        },
      );
    } catch (err: unknown) {
      if (isAbortError(err) || ctx.input.signal?.aborted) {
        const checkpointId = await this.#persistLoopCheckpoint(ctx);
        return {
          status: 'ABORTED',
          taskId: ctx.claim.taskId,
          stepId: ctx.claim.stepId,
          runId: ctx.claim.runId,
          leaseId: ctx.claim.leaseId,
          checkpointId,
          totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
          totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
          modelCalls: ctx.modelCalls,
        };
      }
      await this.#persistLoopCheckpoint(ctx).catch(() => undefined);
      throw err;
    }

    if (toolResult.costMicroUsd !== undefined) {
      ctx.totalToolCost += toolResult.costMicroUsd;
    }

    ctx.episodicHistory.push({
      role: 'assistant',
      content: canonicalizeJson(decision),
    });
    ctx.episodicHistory.push({
      role: 'tool',
      name: decision.toolName,
      toolCallId: callId,
      content: canonicalizeJson({
        isError: toolResult.isError,
        output: toolResult.output,
      }),
    });
    ctx.evidenceRefs.push(`tool:${decision.toolName}:${callId}`);
    ctx.workingState = {
      ...ctx.workingState,
      lastToolName: decision.toolName,
      lastToolOutput: toolResult.output,
    };
    ctx.iteration += 1;
    await this.#persistLoopCheckpoint(ctx);
    return null;
  }

  async #recordActionDenialNote(
    ctx: MutableLoopContext,
    actionLookupKey: string,
    recorded: RecordedCheckpointAction,
    nextStatus: ActionIntentStatus,
    reasonLabel: string,
  ): Promise<void> {
    const denialNote = `Action "${actionLookupKey}" was NOT dispatched because approval/intent status is ${reasonLabel} (actionIntentId=${recorded.actionIntentId}).`;
    const alreadyNoted = ctx.episodicHistory.some(
      (entry) => entry.role === 'user' && entry.content === denialNote,
    );
    if (recorded.status !== nextStatus || !alreadyNoted) {
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: nextStatus,
      };
      if (!alreadyNoted) {
        ctx.episodicHistory.push({
          role: 'user',
          content: denialNote,
        });
      }
      await this.#persistLoopCheckpoint(ctx);
    }
  }

  async #handlePreDispatchIntentTerminalOrAmbiguous(
    ctx: MutableLoopContext,
    actionLookupKey: string,
    recorded: RecordedCheckpointAction,
    liveIntent: KernelActionIntentView,
  ): Promise<boolean> {
    if (
      liveIntent.status === 'SUCCEEDED' ||
      liveIntent.attempts.some((a) => a.status === 'EFFECT_CONFIRMED')
    ) {
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: 'SUCCEEDED',
      };
      await this.#persistLoopCheckpoint(ctx);
      return true;
    }

    const handedOffAttempt = liveIntent.attempts.find((a) => a.status === 'HANDOFF_MARKED');
    if (
      handedOffAttempt !== undefined ||
      liveIntent.attempts.some((a) => a.status === 'ACKNOWLEDGED' || a.status === 'UNKNOWN') ||
      liveIntent.status === 'DISPATCHED' ||
      liveIntent.status === 'UNKNOWN' ||
      liveIntent.status === 'MANUAL_REVIEW'
    ) {
      let resolvedAmbiguousStatus: ActionIntentStatus = liveIntent.status;
      if (
        handedOffAttempt !== undefined &&
        this.#kernel.recordHandedOffAttemptUnknown !== undefined
      ) {
        await this.#kernel.recordHandedOffAttemptUnknown({
          companyId: ctx.input.companyId,
          actorPrincipalId: ctx.input.actorPrincipalId,
          idempotencyKey: `action-unknown-restart:${recorded.actionIntentId}:${handedOffAttempt.dispatchAttemptId}`,
          dispatchAttemptId: handedOffAttempt.dispatchAttemptId,
          errorDetail:
            'Worker restarted with unconfirmed HANDOFF_MARKED attempt; classified UNKNOWN for independent reconciliation',
        });
        resolvedAmbiguousStatus = 'UNKNOWN';
      }
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: resolvedAmbiguousStatus,
      };
      await this.#persistLoopCheckpoint(ctx);
      throw new OpcError(
        'CONFLICT_CAS',
        `Action "${actionLookupKey}" is in ambiguous/unreconciled status ${resolvedAmbiguousStatus}; reconciliation is required before step completion`,
        { actionIntentId: recorded.actionIntentId, status: resolvedAmbiguousStatus },
      );
    }

    const effectiveRequiresApproval =
      liveIntent.requiresApproval || !this.#isUnattendedActionAllowed(liveIntent.capabilityRef);
    const apprStatus = liveIntent.latestApprovalStatus;
    const hasAuthorizedAttempt = liveIntent.attempts.some((a) => a.status === 'AUTHORIZED');

    if (
      liveIntent.status === 'CANCELLED' ||
      liveIntent.status === 'FAILED' ||
      (!hasAuthorizedAttempt &&
        effectiveRequiresApproval &&
        apprStatus !== null &&
        (REJECTED_OR_TERMINATED_APPROVAL_STATUSES.has(apprStatus) ||
          (apprStatus !== 'PENDING' && apprStatus !== 'ACTIVE' && apprStatus !== 'EXHAUSTED')))
    ) {
      const nextStatus: ActionIntentStatus =
        liveIntent.status === 'FAILED' ? 'FAILED' : 'CANCELLED';
      await this.#recordActionDenialNote(
        ctx,
        actionLookupKey,
        recorded,
        nextStatus,
        apprStatus ?? liveIntent.status,
      );
      return true;
    }

    return false;
  }

  async #assertAttemptSatisfiesApprovalPolicy(
    ctx: MutableLoopContext,
    actionLookupKey: string,
    recorded: RecordedCheckpointAction,
    intent: KernelActionIntentView,
    attempt: KernelActionIntentView['attempts'][number],
  ): Promise<void> {
    const effectiveRequiresApproval =
      intent.requiresApproval || !this.#isUnattendedActionAllowed(intent.capabilityRef);
    if (!effectiveRequiresApproval) {
      return;
    }

    if (attempt.approvalId === null || attempt.approvalId === undefined) {
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: intent.status,
      };
      await this.#persistLoopCheckpoint(ctx);
      throw new OpcError(
        'FORBIDDEN',
        `Authorized attempt ${attempt.dispatchAttemptId} lacks required human approval binding under current policy`,
        {
          actionIntentId: recorded.actionIntentId,
          dispatchAttemptId: attempt.dispatchAttemptId,
        },
      );
    }

    const apprStatus = intent.latestApprovalStatus;
    if (apprStatus === 'REVOKED' || apprStatus === 'EXPIRED' || apprStatus === 'PENDING') {
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: intent.status,
      };
      await this.#persistLoopCheckpoint(ctx);
      throw new OpcError(
        'FORBIDDEN',
        `Authorized attempt ${attempt.dispatchAttemptId} cannot be dispatched because approval status is ${apprStatus}`,
        {
          actionIntentId: recorded.actionIntentId,
          dispatchAttemptId: attempt.dispatchAttemptId,
          approvalStatus: apprStatus,
        },
      );
    }
  }

  async #reestablishApprovalWait(
    ctx: MutableLoopContext,
    actionLookupKey: string,
    recorded: RecordedCheckpointAction,
    liveIntent: KernelActionIntentView,
    effectiveRequiresApproval: boolean,
  ): Promise<HarnessExecutionResult> {
    const resolvedApprovalId =
      liveIntent.status === 'RETRY_READY'
        ? liveIntent.latestApprovalId
        : (liveIntent.latestApprovalId ?? recorded.approvalId);
    ctx.completedActionKeys[actionLookupKey] = {
      ...recorded,
      approvalId: resolvedApprovalId,
      status: liveIntent.status,
      requiresApproval: effectiveRequiresApproval,
    };
    const checkpointId = await this.#persistLoopCheckpoint(ctx);
    const waitRes = await this.#kernel.registerWait({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
      idempotencyKey: `wait:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:approval:${recorded.actionIntentId}`,
      anchorId: ctx.claim.anchorId,
      anchorSequence: ctx.claim.anchorSequence,
      waitKind: 'EVENT',
      matchEventType: 'action.approved',
      matchCorrelationKey: recorded.actionIntentId,
    });
    return {
      status: 'WAITING_APPROVAL',
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      actionIntentId: recorded.actionIntentId,
      approvalId: resolvedApprovalId,
      waitId: waitRes.waitId,
      checkpointId,
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
    };
  }

  async #dispatchAuthorizedAttempt(
    ctx: MutableLoopContext,
    actionLookupKey: string,
    recorded: RecordedCheckpointAction,
    intent: KernelActionIntentView,
    attempt: KernelActionIntentView['attempts'][number],
    actionAdapter: ExternalActionAdapterPort,
    getActionIntent: NonNullable<RuntimeKernelPort['getActionIntent']>,
    markAttemptHandoff: NonNullable<RuntimeKernelPort['markAttemptHandoff']>,
    recordAttemptOutcome: NonNullable<RuntimeKernelPort['recordAttemptOutcome']>,
  ): Promise<void> {
    await this.#assertAttemptSatisfiesApprovalPolicy(
      ctx,
      actionLookupKey,
      recorded,
      intent,
      attempt,
    );
    if (attempt.leaseId !== ctx.claim.leaseId) {
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: intent.status,
      };
      await this.#persistLoopCheckpoint(ctx);
      throw new OpcError(
        'CONFLICT_CAS',
        `Pre-handoff authorized action attempt ${attempt.dispatchAttemptId} from a prior lease requires reconciliation before step completion`,
        {
          actionIntentId: recorded.actionIntentId,
          dispatchAttemptId: attempt.dispatchAttemptId,
        },
      );
    }
    const attemptIndex = intent.attempts.findIndex(
      (a) => a.dispatchAttemptId === attempt.dispatchAttemptId,
    );
    const isFirstAttempt =
      attempt.attemptNo !== undefined ? attempt.attemptNo === 1 : attemptIndex === 0;
    await this.#handoffDispatchAndRecordOutcome(
      ctx,
      actionLookupKey,
      recorded,
      intent,
      attempt.dispatchAttemptId,
      isFirstAttempt,
      actionAdapter,
      getActionIntent,
      markAttemptHandoff,
      recordAttemptOutcome,
    );
  }

  async #handoffDispatchAndRecordOutcome(
    ctx: MutableLoopContext,
    actionLookupKey: string,
    recorded: RecordedCheckpointAction,
    liveIntent: KernelActionIntentView,
    dispatchAttemptId: string,
    isFirstAttempt: boolean,
    actionAdapter: ExternalActionAdapterPort,
    getActionIntent: NonNullable<RuntimeKernelPort['getActionIntent']>,
    markAttemptHandoff: NonNullable<RuntimeKernelPort['markAttemptHandoff']>,
    recordAttemptOutcome: NonNullable<RuntimeKernelPort['recordAttemptOutcome']>,
  ): Promise<void> {
    const handoffKey = isFirstAttempt
      ? `action-handoff:${recorded.actionIntentId}`
      : `action-handoff:${recorded.actionIntentId}:${dispatchAttemptId}`;
    const outcomeKey = isFirstAttempt
      ? `action-outcome:${recorded.actionIntentId}`
      : `action-outcome:${recorded.actionIntentId}:${dispatchAttemptId}`;

    const handoffRes = await markAttemptHandoff({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      idempotencyKey: handoffKey,
      dispatchAttemptId,
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
    });
    if (handoffRes.replayed) {
      const postHandoffIntent = await getActionIntent({
        companyId: ctx.input.companyId,
        actorPrincipalId: ctx.input.actorPrincipalId,
        actionIntentId: recorded.actionIntentId,
      });
      if (
        await this.#handlePreDispatchIntentTerminalOrAmbiguous(
          ctx,
          actionLookupKey,
          recorded,
          postHandoffIntent,
        )
      ) {
        return;
      }
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: postHandoffIntent.status,
      };
      await this.#persistLoopCheckpoint(ctx);
      throw new OpcError(
        'CONFLICT_CAS',
        `Action "${actionLookupKey}" is in ambiguous/unreconciled status ${postHandoffIntent.status}; reconciliation is required before step completion`,
        {
          actionIntentId: recorded.actionIntentId,
          dispatchAttemptId,
          status: postHandoffIntent.status,
        },
      );
    }

    let receipt: ExternalActionDispatchReceipt;
    try {
      receipt = await this.#withLeaseKeepalive(
        {
          input: ctx.input,
          claim: ctx.claim,
          nextHeartbeatSeq: () => {
            ctx.heartbeatSeq += 1;
            return ctx.heartbeatSeq;
          },
        },
        () =>
          actionAdapter.dispatch(
            {
              companyId: ctx.input.companyId,
              taskId: ctx.claim.taskId,
              stepId: ctx.claim.stepId,
              runId: ctx.claim.runId,
              actionIntentId: recorded.actionIntentId,
              dispatchAttemptId,
              capabilityRef: liveIntent.capabilityRef,
              businessKey: liveIntent.businessKey,
              params: liveIntent.params,
            },
            ctx.input.signal,
          ),
      );
    } catch (dispatchErr: unknown) {
      const rawMessage =
        dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr);
      const trimmedMessage = rawMessage.trim();
      const errorDetail = (
        trimmedMessage.length > 0 ? trimmedMessage : 'External action dispatch failed'
      ).slice(0, 500);
      try {
        await recordAttemptOutcome({
          companyId: ctx.input.companyId,
          actorPrincipalId: ctx.input.actorPrincipalId,
          idempotencyKey: outcomeKey,
          dispatchAttemptId,
          outcome: 'UNKNOWN',
          leaseId: ctx.claim.leaseId,
          fencingEpoch: ctx.claim.fencingEpoch,
          errorDetail,
        });
      } catch (outcomeErr: unknown) {
        if (
          outcomeErr instanceof OpcError &&
          outcomeErr.code === 'FENCING_EPOCH_STALE' &&
          this.#kernel.recordHandedOffAttemptUnknown !== undefined
        ) {
          await this.#kernel.recordHandedOffAttemptUnknown({
            companyId: ctx.input.companyId,
            actorPrincipalId: ctx.input.actorPrincipalId,
            idempotencyKey: `action-unknown-post-lease:${recorded.actionIntentId}:${dispatchAttemptId}`,
            dispatchAttemptId,
            errorDetail,
          });
        }
      }
      ctx.completedActionKeys[actionLookupKey] = {
        ...recorded,
        status: 'UNKNOWN',
      };
      await this.#persistLoopCheckpoint(ctx).catch(() => undefined);
      throw dispatchErr;
    }

    const outcomeRes = await recordAttemptOutcome({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      idempotencyKey: outcomeKey,
      dispatchAttemptId,
      outcome: 'EFFECT_CONFIRMED',
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
      providerAccount: receipt.providerAccount,
      receiptKey: receipt.receiptKey,
      ...(receipt.evidence !== undefined ? { evidence: receipt.evidence } : {}),
    });

    ctx.completedActionKeys[actionLookupKey] = {
      ...recorded,
      status: outcomeRes.intentStatus,
    };
    ctx.evidenceRefs.push(`effect:${recorded.actionIntentId}:${receipt.receiptKey}`);
    ctx.episodicHistory.push({
      role: 'user',
      content: `Action "${actionLookupKey}" approved and dispatched (actionIntentId=${recorded.actionIntentId}, dispatchAttemptId=${dispatchAttemptId}, receiptKey=${receipt.receiptKey}).`,
    });
    await this.#persistLoopCheckpoint(ctx);
  }

  async #reconcileAndDispatchPreparedActions(
    ctx: MutableLoopContext,
  ): Promise<HarnessExecutionResult | null> {
    const actionAdapter = this.#actionAdapter;
    const getActionIntent = this.#kernel.getActionIntent;
    const commitAction = this.#kernel.commitAction;
    const markAttemptHandoff = this.#kernel.markAttemptHandoff;
    const recordAttemptOutcome = this.#kernel.recordAttemptOutcome;
    const canDispatch =
      actionAdapter !== undefined &&
      getActionIntent !== undefined &&
      commitAction !== undefined &&
      markAttemptHandoff !== undefined &&
      recordAttemptOutcome !== undefined;

    if (!canDispatch && !this.#blockUnconfiguredOutboundDispatch && getActionIntent === undefined) {
      return null;
    }

    for (const [actionLookupKey, recorded] of Object.entries(ctx.completedActionKeys)) {
      if (ctx.input.signal?.aborted) {
        break;
      }
      if (
        recorded.status === 'SUCCEEDED' ||
        recorded.status === 'CANCELLED' ||
        recorded.status === 'FAILED'
      ) {
        continue;
      }

      if (getActionIntent === undefined) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'External action adapter is not configured; cannot dispatch approved outbound action',
          { actionIntentId: recorded.actionIntentId },
        );
      }

      const liveIntent = await getActionIntent({
        companyId: ctx.input.companyId,
        actorPrincipalId: ctx.input.actorPrincipalId,
        actionIntentId: recorded.actionIntentId,
      });

      if (
        await this.#handlePreDispatchIntentTerminalOrAmbiguous(
          ctx,
          actionLookupKey,
          recorded,
          liveIntent,
        )
      ) {
        continue;
      }

      const effectiveRequiresApproval =
        liveIntent.requiresApproval || !this.#isUnattendedActionAllowed(liveIntent.capabilityRef);
      const apprStatus = liveIntent.latestApprovalStatus;
      const effectiveApprovalId =
        liveIntent.status === 'RETRY_READY'
          ? liveIntent.latestApprovalId
          : (liveIntent.latestApprovalId ?? recorded.approvalId);
      const currentRecorded: RecordedCheckpointAction =
        effectiveApprovalId !== recorded.approvalId
          ? {
              ...recorded,
              approvalId: effectiveApprovalId,
            }
          : recorded;
      if (effectiveApprovalId !== recorded.approvalId) {
        ctx.completedActionKeys[actionLookupKey] = currentRecorded;
      }

      if (!canDispatch) {
        if (
          effectiveRequiresApproval &&
          (apprStatus === 'PENDING' ||
            (apprStatus === null && liveIntent.status === 'PREPARED'))
        ) {
          return await this.#reestablishApprovalWait(
            ctx,
            actionLookupKey,
            currentRecorded,
            liveIntent,
            effectiveRequiresApproval,
          );
        }
        if (this.#blockUnconfiguredOutboundDispatch) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'External action adapter is not configured; cannot dispatch approved outbound action',
            { actionIntentId: currentRecorded.actionIntentId },
          );
        }
        ctx.completedActionKeys[actionLookupKey] = {
          ...currentRecorded,
          approvalId: effectiveApprovalId,
          status: liveIntent.status,
          requiresApproval: effectiveRequiresApproval,
        };
        continue;
      }

      const existingAuthorized = liveIntent.attempts.find((a) => a.status === 'AUTHORIZED');
      if (existingAuthorized !== undefined) {
        await this.#dispatchAuthorizedAttempt(
          ctx,
          actionLookupKey,
          currentRecorded,
          liveIntent,
          existingAuthorized,
          actionAdapter,
          getActionIntent,
          markAttemptHandoff,
          recordAttemptOutcome,
        );
        continue;
      }

      if (effectiveRequiresApproval) {
        if (
          apprStatus === 'PENDING' ||
          (apprStatus === null && liveIntent.status === 'PREPARED')
        ) {
          return await this.#reestablishApprovalWait(
            ctx,
            actionLookupKey,
            currentRecorded,
            liveIntent,
            effectiveRequiresApproval,
          );
        }
        if (apprStatus !== 'ACTIVE') {
          ctx.completedActionKeys[actionLookupKey] = {
            ...currentRecorded,
            status: liveIntent.status,
          };
          await this.#persistLoopCheckpoint(ctx);
          if (apprStatus === null) {
            throw new OpcError(
              'FORBIDDEN',
              `Action "${actionLookupKey}" requires policy approval before outbound dispatch`,
              {
                actionIntentId: currentRecorded.actionIntentId,
                capabilityRef: liveIntent.capabilityRef,
              },
            );
          }
          throw new OpcError(
            'CONFLICT_CAS',
            `Action "${actionLookupKey}" approval is ${apprStatus} without an authorized attempt; reconciliation or re-approval is required`,
            {
              actionIntentId: currentRecorded.actionIntentId,
              capabilityRef: liveIntent.capabilityRef,
              approvalStatus: apprStatus,
            },
          );
        }
      }

      const isRetryCommit =
        liveIntent.status === 'RETRY_READY' || liveIntent.attempts.length > 0;
      const nextAttemptOrdinal = liveIntent.attempts.length + 1;
      const commitKey = !isRetryCommit
        ? `action-commit:${currentRecorded.actionIntentId}`
        : effectiveApprovalId !== null
          ? `action-commit:${currentRecorded.actionIntentId}:attempt:${nextAttemptOrdinal}:approval:${effectiveApprovalId}`
          : `action-commit:${currentRecorded.actionIntentId}:attempt:${nextAttemptOrdinal}`;

      let commitRes: KernelCommitActionResult;
      try {
        commitRes = await commitAction({
          companyId: ctx.input.companyId,
          actorPrincipalId: ctx.input.actorPrincipalId,
          idempotencyKey: commitKey,
          actionIntentId: currentRecorded.actionIntentId,
          leaseId: ctx.claim.leaseId,
          fencingEpoch: ctx.claim.fencingEpoch,
          approvalId: effectiveApprovalId,
        });
      } catch (err: unknown) {
        if (err instanceof OpcError && err.code === 'INVALID_STATE_TRANSITION') {
          const recheck = await getActionIntent({
            companyId: ctx.input.companyId,
            actorPrincipalId: ctx.input.actorPrincipalId,
            actionIntentId: currentRecorded.actionIntentId,
          });
          if (
            await this.#handlePreDispatchIntentTerminalOrAmbiguous(
              ctx,
              actionLookupKey,
              currentRecorded,
              recheck,
            )
          ) {
            continue;
          }
          const recheckAuthorized = recheck.attempts.find((a) => a.status === 'AUTHORIZED');
          if (recheckAuthorized !== undefined) {
            await this.#dispatchAuthorizedAttempt(
              ctx,
              actionLookupKey,
              currentRecorded,
              recheck,
              recheckAuthorized,
              actionAdapter,
              getActionIntent,
              markAttemptHandoff,
              recordAttemptOutcome,
            );
            continue;
          }
        }
        throw err;
      }

      const postCommitIntent = await getActionIntent({
        companyId: ctx.input.companyId,
        actorPrincipalId: ctx.input.actorPrincipalId,
        actionIntentId: currentRecorded.actionIntentId,
      });
      if (
        await this.#handlePreDispatchIntentTerminalOrAmbiguous(
          ctx,
          actionLookupKey,
          currentRecorded,
          postCommitIntent,
        )
      ) {
        continue;
      }
      const postAttempt = postCommitIntent.attempts.find(
        (a) => a.dispatchAttemptId === commitRes.dispatchAttemptId,
      );
      if (postAttempt !== undefined && postAttempt.status !== 'AUTHORIZED') {
        ctx.completedActionKeys[actionLookupKey] = {
          ...currentRecorded,
          status: postCommitIntent.status,
        };
        await this.#persistLoopCheckpoint(ctx);
        throw new OpcError(
          'CONFLICT_CAS',
          `Action "${actionLookupKey}" commit attempt ${commitRes.dispatchAttemptId} is in non-dispatchable status ${postAttempt.status}`,
          {
            actionIntentId: currentRecorded.actionIntentId,
            dispatchAttemptId: commitRes.dispatchAttemptId,
            attemptStatus: postAttempt.status,
            intentStatus: postCommitIntent.status,
          },
        );
      }
      if (commitRes.replayed) {
        if (postAttempt !== undefined) {
          await this.#assertAttemptSatisfiesApprovalPolicy(
            ctx,
            actionLookupKey,
            currentRecorded,
            postCommitIntent,
            postAttempt,
          );
        }
        if (postAttempt?.leaseId !== ctx.claim.leaseId) {
          ctx.completedActionKeys[actionLookupKey] = {
            ...currentRecorded,
            status: postCommitIntent.status,
          };
          await this.#persistLoopCheckpoint(ctx);
          throw new OpcError(
            'CONFLICT_CAS',
            `Pre-handoff authorized action attempt ${commitRes.dispatchAttemptId} from a prior lease requires reconciliation before step completion`,
            {
              actionIntentId: currentRecorded.actionIntentId,
              dispatchAttemptId: commitRes.dispatchAttemptId,
            },
          );
        }
      }

      const postAttemptIndex = postCommitIntent.attempts.findIndex(
        (a) => a.dispatchAttemptId === commitRes.dispatchAttemptId,
      );
      const isFirstAttempt =
        commitRes.attemptNo !== undefined
          ? commitRes.attemptNo === 1
          : postAttempt?.attemptNo !== undefined
            ? postAttempt.attemptNo === 1
            : postAttemptIndex >= 0
              ? postAttemptIndex === 0
              : !isRetryCommit;

      await this.#handoffDispatchAndRecordOutcome(
        ctx,
        actionLookupKey,
        currentRecorded,
        postCommitIntent,
        commitRes.dispatchAttemptId,
        isFirstAttempt,
        actionAdapter,
        getActionIntent,
        markAttemptHandoff,
        recordAttemptOutcome,
      );
    }

    return null;
  }

  async #buildAbortedResult(ctx: MutableLoopContext): Promise<HarnessExecutionResult> {
    const checkpointId = await this.#persistLoopCheckpoint(ctx);
    return {
      status: 'ABORTED',
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      checkpointId,
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
    };
  }

  async #handlePrepareActionDecision(
    ctx: MutableLoopContext,
    decision: Extract<ModelDecision, { readonly type: 'prepare_action' }>,
  ): Promise<HarnessExecutionResult | null> {
    const actionParams = decision.params ?? {};
    // Policy-gated approval enforcement: ignore untrusted model decision.requiresApproval: false.
    const requiresApproval = !this.#isUnattendedActionAllowed(decision.capabilityRef);
    const signature = buildCanonicalActionSignature({
      kind: 'prepare_action',
      tool: decision.capabilityRef,
      args: {
        businessKey: decision.businessKey,
        params: actionParams,
      },
    });
    const loopCheck = ctx.loopDetector.record(signature);
    if (loopCheck.looped) {
      return await this.#buildHaltedLoopResult(ctx, loopCheck.reason!, signature);
    }

    const actionLookupKey = `${decision.capabilityRef}:${decision.businessKey}`;
    const currentParamsHash = computePrepareActionParamsHash(decision);
    const existingAction = ctx.completedActionKeys[actionLookupKey];
    if (existingAction !== undefined) {
      const expectedHash = existingAction.requestParamsHash ?? existingAction.paramsHash;
      if (expectedHash !== currentParamsHash) {
        throw new OpcError(
          'IDEMPOTENCY_CONFLICT',
          `Action "${actionLookupKey}" was already prepared with different parameters`,
          {
            capabilityRef: decision.capabilityRef,
            businessKey: decision.businessKey,
            actionIntentId: existingAction.actionIntentId,
            existingParamsHash: expectedHash ?? null,
            requestedParamsHash: currentParamsHash,
          },
        );
      }

      // Idempotent crash-recovery skip: never re-prepare an already-recorded businessKey.
      ctx.episodicHistory.push({
        role: 'assistant',
        content: canonicalizeJson(decision),
      });
      ctx.episodicHistory.push({
        role: 'user',
        content: `Action "${actionLookupKey}" was already recorded (actionIntentId=${existingAction.actionIntentId}, status=${existingAction.status}); skipping duplicate execution.`,
      });
      ctx.iteration += 1;
      await this.#persistLoopCheckpoint(ctx);
      const pendingActionResult = await this.#reconcileAndDispatchPreparedActions(ctx);
      if (pendingActionResult !== null) {
        return pendingActionResult;
      }
      if (ctx.input.signal?.aborted) {
        return await this.#buildAbortedResult(ctx);
      }
      return null;
    }

    if (
      !requiresApproval &&
      this.#blockUnconfiguredOutboundDispatch &&
      this.#actionAdapter === undefined
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `External action adapter is not configured for outbound capability "${decision.capabilityRef}"`,
        { capabilityRef: decision.capabilityRef },
      );
    }

    const estimatedCost = parseOptionalMicroUsd(decision.estimatedCostMicroUsd);
    const prepared = await this.#kernel.prepareAction({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      idempotencyKey: `prep:${ctx.claim.stepId}:${decision.capabilityRef}:${decision.businessKey}`,
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      capabilityRef: decision.capabilityRef,
      businessKey: decision.businessKey,
      ...(decision.targetRef !== undefined ? { targetRef: decision.targetRef } : {}),
      params: actionParams,
      ...(estimatedCost !== undefined ? { estimatedCostMicroUsd: estimatedCost } : {}),
      requiresApproval,
    });

    const effectiveRequiresApproval = requiresApproval || prepared.requiresApproval;

    ctx.completedActionKeys[actionLookupKey] = {
      actionIntentId: prepared.actionIntentId,
      approvalId: prepared.approvalId,
      status: prepared.status,
      requiresApproval: effectiveRequiresApproval,
      paramsHash: prepared.paramsHash,
      requestParamsHash: currentParamsHash,
    };
    ctx.evidenceRefs.push(`action:${prepared.actionIntentId}`);
    ctx.episodicHistory.push({
      role: 'assistant',
      content: canonicalizeJson(decision),
    });
    ctx.episodicHistory.push({
      role: 'user',
      content: `Action "${actionLookupKey}" prepared (actionIntentId=${prepared.actionIntentId}, requiresApproval=${String(effectiveRequiresApproval)}).`,
    });
    ctx.workingState = {
      ...ctx.workingState,
      lastPreparedActionIntentId: prepared.actionIntentId,
    };
    ctx.iteration += 1;

    const checkpointId = await this.#persistLoopCheckpoint(ctx);
    if (!effectiveRequiresApproval) {
      const pendingActionResult = await this.#reconcileAndDispatchPreparedActions(ctx);
      if (pendingActionResult !== null) {
        return pendingActionResult;
      }
      if (ctx.input.signal?.aborted) {
        return await this.#buildAbortedResult(ctx);
      }
      return null;
    }

    const waitRes = await this.#kernel.registerWait({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
      idempotencyKey: `wait:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:approval:${prepared.actionIntentId}`,
      anchorId: ctx.claim.anchorId,
      anchorSequence: ctx.claim.anchorSequence,
      waitKind: 'EVENT',
      matchEventType: 'action.approved',
      matchCorrelationKey: prepared.actionIntentId,
    });

    return {
      status: 'WAITING_APPROVAL',
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      actionIntentId: prepared.actionIntentId,
      approvalId: prepared.approvalId,
      waitId: waitRes.waitId,
      checkpointId,
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
    };
  }

  async #handleAskUserDecision(
    ctx: MutableLoopContext,
    decision: Extract<ModelDecision, { readonly type: 'ask_user' }>,
  ): Promise<HarnessExecutionResult> {
    const submitClarification = this.#kernel.submitClarificationRequest;
    if (submitClarification === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Clarification requests are not enabled on this runtime kernel port',
        { stepId: ctx.claim.stepId },
      );
    }

    const options = decision.options ?? [];
    const requiredMaterials = decision.requiredMaterials ?? [];
    const signature = buildCanonicalActionSignature({
      kind: 'ask_user',
      tool: 'ask_user',
      args: {
        question: decision.question,
        rationale: decision.rationale,
        options,
        requiredMaterials,
      },
    });
    const loopCheck = ctx.loopDetector.record(signature);
    if (loopCheck.looped) {
      return await this.#buildHaltedLoopResult(ctx, loopCheck.reason!, signature);
    }

    const clarificationIter = ctx.iteration;
    const clarificationRef = `clarify:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:${clarificationIter}`;
    ctx.episodicHistory.push({
      role: 'assistant',
      content: canonicalizeJson(decision),
    });
    ctx.episodicHistory.push({
      role: 'user',
      content: `Waiting for user clarification (${clarificationRef}): ${decision.question}`,
    });
    ctx.evidenceRefs.push(`clarification:${clarificationRef}`);
    ctx.workingState = {
      ...ctx.workingState,
      pendingClarification: {
        requestRef: clarificationRef,
        question: decision.question,
        rationale: decision.rationale,
        options,
        requiredMaterials,
        ...(decision.resumeHint !== undefined ? { resumeHint: decision.resumeHint } : {}),
      },
    };
    ctx.iteration += 1;
    ctx.checkpointSeq += 1;
    const checkpointPayload = this.#buildCheckpointPayload(ctx);

    const res = await submitClarification({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
      idempotencyKey: clarificationRef,
      anchorId: ctx.claim.anchorId,
      anchorSequence: ctx.claim.anchorSequence,
      ...(ctx.input.threadId !== undefined ? { threadId: ctx.input.threadId } : {}),
      question: decision.question,
      rationale: decision.rationale,
      ...(decision.options !== undefined ? { options: decision.options } : {}),
      ...(decision.requiredMaterials !== undefined
        ? { requiredMaterials: decision.requiredMaterials }
        : {}),
      ...(decision.resumeHint !== undefined ? { resumeHint: decision.resumeHint } : {}),
      checkpointPayload,
    });

    return {
      status: 'WAITING_CLARIFICATION',
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      clarificationId: res.clarificationId,
      waitId: res.waitId,
      correlationKey: res.correlationKey,
      checkpointId: res.checkpointId ?? '',
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
    };
  }

  async #handleCompleteDecision(
    ctx: MutableLoopContext,
    decision: Extract<ModelDecision, { readonly type: 'complete' }>,
  ): Promise<HarnessExecutionResult> {
    if (
      Object.keys(ctx.completedActionKeys).length > 0 &&
      (this.#actionAdapter !== undefined ||
        this.#blockUnconfiguredOutboundDispatch ||
        this.#kernel.getActionIntent !== undefined)
    ) {
      const pendingResult = await this.#reconcileAndDispatchPreparedActions(ctx);
      if (pendingResult !== null) {
        return pendingResult;
      }
      if (ctx.input.signal?.aborted) {
        return await this.#buildAbortedResult(ctx);
      }
      for (const [key, rec] of Object.entries(ctx.completedActionKeys)) {
        if (
          rec.status !== 'SUCCEEDED' &&
          rec.status !== 'CANCELLED' &&
          rec.status !== 'FAILED'
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Cannot complete step while prepared action "${key}" remains unresolved (status=${rec.status})`,
            {
              actionIntentId: rec.actionIntentId,
              status: rec.status,
            },
          );
        }
      }
    }

    const logicalId = ctx.input.artifactLogicalId ?? `step-${ctx.claim.stepId}-output`;
    let artifactInfo = ctx.submittedArtifact;
    if (artifactInfo === null) {
      const stored = await this.#artifactStore.writeContent({
        companyId: ctx.input.companyId,
        logicalId,
        bytes: decision.outputText,
      });
      const registered = await this.#kernel.registerArtifact({
        companyId: ctx.input.companyId,
        actorPrincipalId: ctx.input.actorPrincipalId,
        idempotencyKey: `art:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}:${logicalId}`,
        taskId: ctx.claim.taskId,
        stepId: ctx.claim.stepId,
        runId: ctx.claim.runId,
        leaseId: ctx.claim.leaseId,
        fencingEpoch: ctx.claim.fencingEpoch,
        logicalId,
        contentHash: stored.contentHash,
        storageRef: stored.storageRef,
        byteLength: stored.byteLength,
        mediaType: 'text/plain',
      });
      artifactInfo = {
        artifactId: registered.artifactId,
        storageRef: stored.storageRef,
        contentHash: stored.contentHash,
        byteLength: stored.byteLength,
      };
      ctx.submittedArtifact = artifactInfo;
    }

    const submitted = await this.#kernel.submitStepResult({
      companyId: ctx.input.companyId,
      actorPrincipalId: ctx.input.actorPrincipalId,
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      fencingEpoch: ctx.claim.fencingEpoch,
      idempotencyKey: `submit:${ctx.claim.stepId}:${ctx.claim.runId}:${ctx.claim.fencingEpoch}`,
      output: {
        tier: ctx.claim.executionTier,
        summary: decision.summary,
        outputText: decision.outputText,
        totalModelCostMicroUsd: ctx.totalModelCost.toString(),
        totalToolCostMicroUsd: ctx.totalToolCost.toString(),
        modelCalls: ctx.modelCalls,
      },
      artifactId: artifactInfo.artifactId,
    });

    return {
      status: 'SUBMITTED_FOR_VERIFICATION',
      taskId: ctx.claim.taskId,
      stepId: ctx.claim.stepId,
      runId: ctx.claim.runId,
      leaseId: ctx.claim.leaseId,
      artifactId: artifactInfo.artifactId,
      storageRef: artifactInfo.storageRef,
      contentHash: artifactInfo.contentHash,
      stepResultId: submitted.stepResultId,
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
      iterationsExecuted: ctx.iteration + 1,
    };
  }

  async #executeModelLoopStep(
    input: HarnessExecuteStepInput,
    claim: KernelClaimStepResult,
    initialState: HarnessCheckpointState,
    loopDetector: LoopDetector,
    modelId: string,
    selectedModelCaps: ModelCapabilities,
  ): Promise<HarnessExecutionResult> {
    const maxIterations = input.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    const maxRepairRetries = input.maxRepairRetries ?? DEFAULT_MAX_REPAIR_RETRIES;
    const maxContextTokens = input.maxContextTokens ?? selectedModelCaps.maxContextTokens;
    const outputReserveTokens = Math.min(
      input.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS,
      selectedModelCaps.maxOutputTokens,
    );
    const supportsJsonMode = selectedModelCaps.supportsJsonMode;
    const trimmedReasoningEffort = input.reasoningEffort?.trim();
    const reasoningEffort =
      selectedModelCaps.supportsReasoningEffort === true &&
      trimmedReasoningEffort !== undefined &&
      trimmedReasoningEffort.length > 0 &&
      trimmedReasoningEffort.toLowerCase() !== 'none'
        ? trimmedReasoningEffort
        : undefined;

    const ctx: MutableLoopContext = {
      input,
      claim,
      loopDetector,
      modelId,
      outputReserveTokens,
      supportsJsonMode,
      reasoningEffort,
      iteration: initialState.iteration,
      workingState: { ...initialState.workingState },
      evidenceRefs: [...initialState.evidenceRefs],
      episodicHistory: [...initialState.episodicHistory],
      completedActionKeys: { ...initialState.completedActionKeys },
      modelCalls: initialState.modelCalls,
      totalModelCost: BigInt(initialState.totalModelCostMicroUsd),
      totalToolCost: BigInt(initialState.totalToolCostMicroUsd),
      pendingQuotaTicketId: initialState.pendingQuotaTicketId,
      pendingQuotaTicketTokens: initialState.pendingQuotaTicketTokens ?? null,
      submittedArtifact: initialState.submittedArtifact,
      checkpointSeq: initialState.checkpointSeq,
      slotSeq: initialState.slotSeq,
      heartbeatSeq: initialState.heartbeatSeq,
    };

    const pendingActionResult = await this.#reconcileAndDispatchPreparedActions(ctx);
    if (pendingActionResult !== null) {
      return pendingActionResult;
    }
    if (input.signal?.aborted) {
      return await this.#buildAbortedResult(ctx);
    }

    const startIteration = ctx.iteration;

    while (ctx.iteration < maxIterations) {
      if (input.signal?.aborted) {
        const checkpointId = await this.#persistLoopCheckpoint(ctx);
        return {
          status: 'ABORTED',
          taskId: claim.taskId,
          stepId: claim.stepId,
          runId: claim.runId,
          leaseId: claim.leaseId,
          checkpointId,
          totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
          totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
          modelCalls: ctx.modelCalls,
        };
      }

      if (ctx.iteration > startIteration) {
        ctx.heartbeatSeq += 1;
        await this.#kernel.heartbeat({
          companyId: input.companyId,
          actorPrincipalId: input.actorPrincipalId,
          taskId: claim.taskId,
          stepId: claim.stepId,
          runId: claim.runId,
          leaseId: claim.leaseId,
          fencingEpoch: claim.fencingEpoch,
          idempotencyKey: `hb:${claim.stepId}:${claim.runId}:${claim.fencingEpoch}:${ctx.heartbeatSeq}`,
          ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
        });
      }

      const effectiveWorkingState: Record<string, unknown> =
        input.contextWorkingState !== undefined
          ? { ...input.contextWorkingState, ...ctx.workingState }
          : ctx.workingState;
      const effectiveEvidenceRefs: readonly string[] =
        input.contextEvidenceRefs !== undefined
          ? Array.from(new Set([...input.contextEvidenceRefs, ...ctx.evidenceRefs]))
          : ctx.evidenceRefs;

      const contextSnapshot = assembleEightLayerContext({
        maxContextTokens,
        constitutionPolicy: input.constitutionPolicy,
        goalAcceptance: input.goalAcceptance,
        taskContract: input.taskContract,
        outputReserveTokens,
        workingState: effectiveWorkingState,
        evidenceRefs: effectiveEvidenceRefs,
        episodicHistory: ctx.episodicHistory,
        ...(input.scratch !== undefined ? { scratch: input.scratch } : {}),
      });

      let queuedTicketId: TicketId | null = null;
      let queuedTicketExpiresAtIso = '';
      let queuedTicketTokens = 0;
      let abortedMidStream = false;
      let decision: ModelDecision;

      try {
        decision = await parseStructuredWithRepair(
          ModelDecisionSchema,
          async (repairContext) => {
            const invokeMessages =
              repairContext === null
                ? contextSnapshot.messages
                : [
                    ...contextSnapshot.messages,
                    { role: 'assistant' as const, content: repairContext.previousRawText },
                    { role: 'user' as const, content: formatStructuredRepairPrompt(repairContext) },
                  ];

            const outcome = await this.#invokeModelWithQuota(
              ctx,
              invokeMessages,
              contextSnapshot.snapshotHash,
              contextSnapshot.totalEstimatedInputTokens + contextSnapshot.reservedOutputTokens,
            );
            if (outcome.kind === 'queued') {
              queuedTicketId = outcome.ticketId;
              queuedTicketExpiresAtIso = outcome.expiresAtIso;
              queuedTicketTokens = outcome.reservedTokens;
              return JSON.stringify({
                type: 'complete',
                outputText: '__QUEUED__',
                summary: 'queued',
              });
            }
            if (outcome.kind === 'aborted') {
              abortedMidStream = true;
              return JSON.stringify({
                type: 'complete',
                outputText: '__ABORTED__',
                summary: 'aborted',
              });
            }
            return outcome.text;
          },
          maxRepairRetries,
        );
      } catch (err: unknown) {
        if (err instanceof OpcError && err.code === 'VALIDATION_ERROR') {
          await this.#persistLoopCheckpoint(ctx);
        }
        throw err;
      }

      if (queuedTicketId !== null) {
        return await this.#parkForQuotaWait(
          ctx,
          queuedTicketId,
          queuedTicketExpiresAtIso,
          queuedTicketTokens,
        );
      }

      if (abortedMidStream) {
        const checkpointId = await this.#persistLoopCheckpoint(ctx);
        return {
          status: 'ABORTED',
          taskId: claim.taskId,
          stepId: claim.stepId,
          runId: claim.runId,
          leaseId: claim.leaseId,
          checkpointId,
          totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
          totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
          modelCalls: ctx.modelCalls,
        };
      }

      if (decision.type === 'call_tool') {
        const halted = await this.#handleToolCallDecision(ctx, decision);
        if (halted !== null) {
          return halted;
        }
        continue;
      }

      if (decision.type === 'prepare_action') {
        const haltedOrWait = await this.#handlePrepareActionDecision(ctx, decision);
        if (haltedOrWait !== null) {
          return haltedOrWait;
        }
        continue;
      }

      if (decision.type === 'ask_user') {
        return await this.#handleAskUserDecision(ctx, decision);
      }

      return await this.#handleCompleteDecision(ctx, decision);
    }

    const checkpointId = await this.#persistLoopCheckpoint(ctx);
    return {
      status: 'HALTED_MAX_ITERATIONS',
      taskId: claim.taskId,
      stepId: claim.stepId,
      runId: claim.runId,
      leaseId: claim.leaseId,
      checkpointId,
      maxIterations,
      totalModelCostMicroUsd: microUsd(ctx.totalModelCost),
      totalToolCostMicroUsd: microUsd(ctx.totalToolCost),
      modelCalls: ctx.modelCalls,
    };
  }
}
