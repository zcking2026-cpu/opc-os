export interface ApiErrorBody {
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly details?: unknown;
  };
}

export class OpcApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'OpcApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface OverviewQuotaDto {
  readonly maxAgents: number;
  readonly maxRequests: number;
  readonly maxQueued: number;
  readonly maxWaitMs: number;
  readonly version: number;
  readonly headcount: number;
  readonly runningDistinctAgents: number;
  readonly occupiedSlots: number;
  readonly queuedCount: number;
  readonly headcountOverLimit: boolean;
  readonly requestsOverLimit: boolean;
  readonly overLimit: boolean;
}

export interface BudgetAccountDto {
  readonly accountId: string;
  readonly companyId: string;
  readonly name: string;
  readonly currency: string;
  readonly totalCapMicroUsd: string;
  readonly allocatedMicroUsd: string;
  readonly totalNetOverspendMicroUsd: string;
  readonly availableMicroUsd: string;
  readonly frozen: boolean;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface EnvelopeDto {
  readonly envelopeId: string;
  readonly companyId: string;
  readonly accountId: string;
  readonly parentEnvelopeId: string | null;
  readonly ownerPrincipalId: string | null;
  readonly orgId: string | null;
  readonly label: string | null;
  readonly capMicroUsd: string;
  readonly freeMicroUsd: string;
  readonly delegatedMicroUsd: string;
  readonly heldMicroUsd: string;
  readonly riskMicroUsd: string;
  readonly actualMicroUsd: string;
  readonly netOverspendMicroUsd: string;
  readonly frozen: boolean;
  readonly closed: boolean;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface TaskStepDto {
  readonly stepId: string;
  readonly stepKey: string;
  readonly title: string;
  readonly executionTier: string;
  readonly capabilityRef: string | null;
  readonly status: string;
  readonly epoch: number;
  readonly maxRetries: number;
  readonly retryCount: number;
  readonly assignedPrincipalId: string | null;
  readonly envelopeId: string | null;
  readonly version: number;
  readonly planVersion?: number;
  readonly inActivePlan?: boolean;
  readonly blockedReason?: string | null;
}

export interface TaskDto {
  readonly taskId: string;
  readonly companyId: string;
  readonly orgId: string | null;
  readonly createdByPrincipalId: string;
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly status: string;
  readonly priority: number;
  readonly version: number;
  readonly planVersion?: number;
  readonly paused?: boolean;
  readonly pausedReason?: string | null;
  readonly blockedReason?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly steps: readonly TaskStepDto[];
}

export interface TaskDetailDto extends TaskDto {
  readonly acceptanceCriteria: readonly string[];
}

export interface RecentTaskDto {
  readonly taskId: string;
  readonly title: string;
  readonly status: string;
  readonly priority: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface OverviewDto {
  readonly company: {
    readonly companyId: string;
    readonly name: string;
    readonly status: string;
    readonly createdAtIso: string;
    readonly updatedAtIso: string;
  };
  readonly guard: {
    readonly companyId: string;
    readonly stopped: boolean;
    readonly stopEpoch: number;
    readonly recoveryEpoch: number;
    readonly eventSeq: string;
    readonly updatedAtIso: string;
  };
  readonly quota: OverviewQuotaDto;
  readonly budgets: {
    readonly accounts: readonly BudgetAccountDto[];
    readonly envelopes: readonly EnvelopeDto[];
  };
  readonly tasks: readonly TaskDto[];
  readonly recentTasks?: readonly RecentTaskDto[];
  readonly pendingApprovalsCount: number;
}

export interface ConfiguredModelCatalogItemDto {
  readonly modelId: string;
  readonly displayName: string;
  readonly providerId: string;
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
  readonly supportsStreaming: boolean;
  readonly supportsToolCalls: boolean;
  readonly supportsJsonMode: boolean;
  readonly inputMicroUsdPerMillion: string;
  readonly outputMicroUsdPerMillion: string;
  readonly supportedTiers: readonly string[];
  readonly qualityScore: number;
  readonly expectedLatencyMs: number;
  readonly expectedModelCostMicroUsd: string;
  readonly isDefault: boolean;
}

export interface ModelCatalogDto {
  readonly configured: boolean;
  readonly providerId: string | null;
  readonly defaultModelId: string | null;
  readonly models: readonly ConfiguredModelCatalogItemDto[];
}

export interface ApprovalBusinessPreviewFieldDto {
  readonly label: string;
  readonly value: string;
  readonly multiline?: boolean;
}

export interface ApprovalBusinessPreviewDto {
  readonly kind: 'file_diff' | 'email' | 'publish' | 'payment' | 'generic';
  readonly title: string;
  readonly summary: string;
  readonly fields: readonly ApprovalBusinessPreviewFieldDto[];
  readonly incomplete?: boolean;
  readonly missingTerms?: readonly string[];
}

export interface PendingApprovalDto {
  readonly approvalId: string;
  readonly companyId: string;
  readonly actionIntentId: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly targetRef: string;
  readonly params: Record<string, unknown>;
  readonly paramsHash: string;
  readonly requesterPrincipalId: string;
  readonly remaining: number;
  readonly estimatedCostMicroUsd: string;
  readonly status: 'PENDING';
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly businessSummary?: string;
  readonly businessPreview?: ApprovalBusinessPreviewDto | null;
  readonly reviewRef?: string;
}

export type ApprovalHistoryCategory = 'action' | 'verification' | 'clarification';

export interface ApprovalHistoryItemDto {
  readonly id: string;
  readonly category: ApprovalHistoryCategory;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly stepId: string;
  readonly stepTitle: string;
  readonly title: string;
  readonly summary: string;
  readonly decisionOutcome:
    | 'APPROVED'
    | 'REVOKED'
    | 'EXPIRED_UNAPPROVED'
    | 'PASS'
    | 'RETRY'
    | 'FAIL'
    | 'ANSWERED'
    | 'CANCELLED'
    | 'EXPIRED';
  readonly effectiveLifecycleStatus: string;
  readonly actorPrincipalId: string | null;
  readonly actorName: string | null;
  readonly decidedAt: string | null;
  readonly recordedAt: string;
  readonly notes: string | null;
  readonly approvedAt?: string | null;
  readonly approverName?: string | null;
  readonly estimatedCostMicroUsd?: string | null;
  readonly capabilityRef?: string | null;
  readonly targetRef?: string | null;
}

export interface ApprovalHistoryResponseDto {
  readonly items: readonly ApprovalHistoryItemDto[];
  readonly counts: {
    readonly action: number;
    readonly verification: number;
    readonly clarification: number;
    readonly total: number;
  };
}

export interface SessionIdentityDto {
  readonly companyId: string;
  readonly principalId: string;
  readonly principalName: string;
  readonly kind: 'human' | 'agent' | 'service';
  readonly canUseFounderDesk: boolean;
}

export type StepReviewStatus =
  | 'NONE'
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'NEEDS_REWORK'
  | 'FAILED';

export interface MediaAttachmentPublicDto {
  readonly attachmentId: string;
  readonly filename: string;
  readonly mediaKind: 'image' | 'video' | 'audio' | 'document' | 'other';
  readonly mimeType: string;
  readonly byteLength: number;
  readonly direction: 'input' | 'output';
  readonly summary: string | null;
  readonly threadId: string | null;
  readonly taskId: string | null;
  readonly stepId: string | null;
  readonly createdAtIso: string;
}

export interface OpenClarificationDto {
  readonly clarificationId: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly stepTitle: string;
  readonly planVersion: number;
  readonly question: string;
  readonly rationale: string;
  readonly options: readonly string[];
  readonly requiredMaterials: readonly string[];
  readonly resumeHint: string;
  readonly createdAtIso: string;
}

export interface DeliverableSourceDto {
  readonly kind: 'attachment' | 'memory' | 'execution_rag' | 'upstream_step';
  readonly id: string;
  readonly title: string;
  readonly sourceRef?: string | null;
  readonly version?: number | null;
  readonly timestampIso?: string | null;
  readonly excerptSummary?: string | null;
}

export interface AcceptanceCheckDto {
  readonly criterion: string;
  readonly status: 'AUTO_PASSED' | 'NEEDS_USER_REVIEW' | 'FAILED';
  readonly detail: string;
}

export interface StepDiagnosticsDrawerDto {
  readonly executorRole: string | null;
  readonly selectionReason: string;
  readonly strategySummary: string | null;
  readonly ragStatus: string | null;
  readonly stepId: string;
  readonly epoch: number;
  readonly artifactId: string | null;
}

export interface TaskStatusNarrativeDto {
  readonly completedSummary: string;
  readonly blockedSummary: string | null;
  readonly nextSummary: string;
}

export interface SupersededStepSummaryDto {
  readonly stepId: string;
  readonly title: string;
  readonly planVersion: number;
  readonly status: string;
}

export interface TaskDeliverableStepUserDto {
  readonly stepId: string;
  readonly title: string;
  readonly status: string;
  readonly businessStatus: string;
  readonly reviewStatus: StepReviewStatus;
  readonly resultId: string | null;
  readonly canRetry: boolean;
  readonly retriesExhausted: boolean;
  readonly summary: string | null;
  readonly deliverableText: string | null;
  readonly deliverableTruncated: boolean;
  readonly deliverableUnavailableReason: string | null;
  readonly submittedAtIso: string | null;
  readonly verifiedAtIso?: string | null;
  readonly verificationVerdict?: string | null;
  readonly verificationNotes?: string | null;
  readonly mediaDeliverables?: readonly MediaAttachmentPublicDto[];
  readonly planVersion?: number;
  readonly blockedCode?: string | null;
  readonly blockedNextAction?: string | null;
  readonly actualCostUsdFormatted?: string | null;
  readonly sources?: readonly DeliverableSourceDto[];
  readonly acceptanceChecks?: readonly AcceptanceCheckDto[];
  readonly limitations?: readonly string[];
  readonly diagnostics?: StepDiagnosticsDrawerDto | null;
}

export interface TaskDeliverablesUserDto {
  readonly audience: 'user';
  readonly taskId: string;
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly status: string;
  readonly version: number;
  readonly businessStatus: string;
  readonly waitingReason: string | null;
  readonly canCompleteTask: boolean;
  readonly hasFailedSteps: boolean;
  readonly steps: readonly TaskDeliverableStepUserDto[];
  readonly inputAttachments?: readonly MediaAttachmentPublicDto[];
  readonly planVersion?: number;
  readonly paused?: boolean;
  readonly pausedReason?: string | null;
  readonly blockedReason?: string | null;
  readonly actualCostUsdFormatted?: string | null;
  readonly statusNarrative?: TaskStatusNarrativeDto | null;
  readonly openClarifications?: readonly OpenClarificationDto[];
  readonly supersededSteps?: readonly SupersededStepSummaryDto[];
}

export interface StepModelUsageDto {
  readonly modelName: string;
  readonly inputTokens: string;
  readonly outputTokens: string;
  readonly costMicroUsd: string;
}

export interface TaskDeliverableStepOpsDto extends TaskDeliverableStepUserDto {
  readonly stepKey: string;
  readonly executionTier: string;
  readonly epoch: number;
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly verdict: string | null;
  readonly artifactId: string | null;
  readonly contentHash: string | null;
  readonly storageRef: string | null;
  readonly byteLength: string | null;
  readonly usageByModel: readonly StepModelUsageDto[];
}

export interface TaskDeliverablesOpsDto
  extends Omit<TaskDeliverablesUserDto, 'audience' | 'steps'> {
  readonly audience: 'ops';
  readonly totalCostMicroUsd: string;
  readonly steps: readonly TaskDeliverableStepOpsDto[];
}

export type ProposalIntensity = 'light' | 'standard' | 'deep';

export interface FounderProposalStepInput {
  readonly title: string;
  readonly intensity?: ProposalIntensity;
  readonly dependsOnStepIndexes?: readonly number[];
}

export interface NormalizeFounderProposalInput {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly orgName?: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly FounderProposalStepInput[];
}

export interface NormalizedFounderProposalStepDto {
  readonly stepKey: string;
  readonly title: string;
  readonly intensity: ProposalIntensity;
  readonly executionTier: 'T1' | 'T2' | 'T3';
  readonly dependsOnStepIndexes: readonly number[];
  readonly dependsOnStepKeys: readonly string[];
}

export interface NormalizedFounderProposalDto {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly orgName: string | null;
  readonly orgId: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly NormalizedFounderProposalStepDto[];
  readonly canDispatch?: boolean;
  readonly capabilityBlockers?: readonly CapabilityBlockerDto[];
}

export interface FounderDeskChatMessageDto {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface FounderDeskReferencedTaskDto {
  readonly taskId: string;
  readonly title: string;
  readonly status: string;
  readonly businessStatus: string;
  readonly summary: string | null;
  readonly reviewStatus: string;
}

export interface PublicProposalStepDto {
  readonly title: string;
  readonly intensity: ProposalIntensity;
  readonly dependsOnStepIndexes: readonly number[];
}

export interface PublicProposalDto {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly orgName: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly PublicProposalStepDto[];
  readonly canDispatch?: boolean;
  readonly capabilityBlockers?: readonly CapabilityBlockerDto[];
}

export interface PublicDispatchSnapshotDto {
  readonly dispatchRef: string;
  readonly proposalId: string;
  readonly phase: 'PREPARED' | 'CREATED' | 'BOUND' | 'DISPATCHED' | 'FAILED';
  readonly taskId: string | null;
  readonly taskThreadId: string | null;
  readonly taskStatus: string | null;
  readonly taskBusinessStatus: string | null;
  readonly publicProposal: PublicProposalDto;
  readonly attachmentIds: readonly string[];
  readonly lastPublicError: string | null;
  readonly updatedAtIso: string;
}

export interface FounderThreadSummaryDto {
  readonly threadId: string;
  readonly kind: 'inbox' | 'task';
  readonly taskId: string | null;
  readonly title: string;
  readonly messageCount: number;
  readonly attachmentCount: number;
  readonly lastMessagePreview: string | null;
  readonly updatedAtIso: string;
}

export interface FounderTaskThreadItemDto {
  readonly taskId: string;
  readonly threadId: string | null;
  readonly title: string;
  readonly status: string;
  readonly businessStatus: string;
  readonly needsReview: boolean;
  readonly messageCount: number;
  readonly attachmentCount: number;
  readonly lastMessagePreview: string | null;
  readonly updatedAtIso: string;
}

export interface ListFounderThreadsResponseDto {
  readonly inboxThread: FounderThreadSummaryDto;
  readonly taskThreads: readonly FounderTaskThreadItemDto[];
  readonly totalTasks: number;
  readonly hasMore: boolean;
}

export type FounderDeskChatMode =
  | 'clarify'
  | 'proposal'
  | 'status_answer'
  | 'qa'
  | 'plan_revision'
  | 'clarification_answered'
  | 'approval_guidance'
  | 'task_control';

export interface PlanRevisionAddStepDto {
  readonly title: string;
  readonly intensity?: ProposalIntensity;
  readonly dependsOnStepIndexes?: readonly number[];
  readonly dimensions?: readonly string[];
}

export interface PlanRevisionProposalDto {
  readonly revisionId?: string;
  readonly targetTaskId?: string;
  readonly baseTaskVersion?: number;
  readonly basePlanVersion?: number;
  readonly summary: string;
  readonly impactSummary: string;
  readonly newGoal?: string | null;
  readonly newAcceptanceCriteria?: readonly string[];
  readonly reuseStepKeys: readonly string[];
  readonly cancelStepKeys: readonly string[];
  readonly supersedeStepKeys?: readonly string[];
  readonly addSteps: readonly PlanRevisionAddStepDto[];
  readonly willInvalidateApprovals?: boolean;
  readonly addedDimensions?: readonly string[];
}

export interface CapabilityBlockerDto {
  readonly capability: string;
  readonly reason: string;
  readonly alternative?: string;
  readonly alternatives?: readonly string[];
}

export interface TaskControlSuggestionDto {
  readonly action: 'pause' | 'resume' | 'cancel';
  readonly reason: string;
}

export interface FounderThreadMessageDto {
  readonly messageId: string;
  readonly seqNo: number;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtIso: string;
  readonly mode?: FounderDeskChatMode;
  readonly followUpQuestions?: readonly string[];
  readonly proposalId?: string;
  readonly proposal?: PublicProposalDto;
  readonly dispatch?: PublicDispatchSnapshotDto;
  readonly seeded?: boolean;
  readonly referencedTasks?: readonly FounderDeskReferencedTaskDto[];
  readonly degraded?: boolean;
  readonly focusTaskId?: string;
  readonly focusStepId?: string;
  readonly focusStepTitle?: string;
  readonly planRevision?: PlanRevisionProposalDto | null;
  readonly canDispatch?: boolean;
  readonly capabilityBlockers?: readonly CapabilityBlockerDto[];
  readonly taskControlSuggestion?: TaskControlSuggestionDto | null;
  readonly clarificationAnsweredId?: string | null;
  readonly attachments: readonly MediaAttachmentPublicDto[];
}

export interface ThreadMessagesResponseDto {
  readonly thread: FounderThreadSummaryDto;
  readonly taskStatus: string | null;
  readonly taskBusinessStatus: string | null;
  readonly messages: readonly FounderThreadMessageDto[];
  readonly threadAttachments: readonly MediaAttachmentPublicDto[];
}

export interface MediaStreamTicketDto {
  readonly ticket: string;
  readonly url: string;
  readonly downloadUrl: string;
  readonly expiresAtIso: string;
}

export interface DispatchProposalInThreadInput {
  readonly sourceMessageId: string;
  readonly proposalId: string;
  readonly draft: PublicProposalDto;
  readonly attachmentIds?: readonly string[];
}

export interface DispatchProposalInThreadResponseDto {
  readonly dispatch: PublicDispatchSnapshotDto;
  readonly taskId: string;
  readonly taskThreadId: string;
  readonly taskStatus: string;
  readonly taskVersion: number;
}

export interface SendFounderDeskChatInput {
  readonly requestId: string;
  readonly messages: readonly FounderDeskChatMessageDto[];
  readonly preferredIntensity?: ProposalIntensity | undefined;
  readonly focusTaskId?: string | undefined;
  readonly focusStepId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly attachmentIds?: readonly string[] | undefined;
  readonly answerClarificationId?: string | undefined;
}

export interface FounderDeskChatResponseDto {
  readonly requestId: string;
  readonly mode: FounderDeskChatMode;
  readonly reply: string;
  readonly followUpQuestions: readonly string[];
  readonly proposal: NormalizedFounderProposalDto | null;
  readonly referencedTasks: readonly FounderDeskReferencedTaskDto[];
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  readonly threadId?: string;
  readonly userMessageId?: string;
  readonly assistantMessageId?: string;
  readonly userAttachments?: readonly MediaAttachmentPublicDto[];
  readonly publicProposal?: PublicProposalDto | null;
  readonly proposalId?: string;
  readonly planRevision?: PlanRevisionProposalDto | null;
  readonly canDispatch?: boolean;
  readonly capabilityBlockers?: readonly CapabilityBlockerDto[];
  readonly taskControlSuggestion?: TaskControlSuggestionDto | null;
  readonly clarificationAnsweredId?: string | null;
}

export interface ReplanTaskInDeskInput {
  readonly revisionId?: string;
  readonly expectedVersion: number;
  readonly expectedPlanVersion: number;
  readonly changeSummary: string;
  readonly newGoal?: string | null;
  readonly newAcceptanceCriteria?: readonly string[];
  readonly reuseStepKeys?: readonly string[];
  readonly cancelStepKeys?: readonly string[];
  readonly supersedeStepKeys?: readonly string[];
  readonly addSteps?: readonly PlanRevisionAddStepDto[];
  readonly invalidateAllPendingApprovals?: boolean;
  readonly idempotencyKey?: string;
}

export interface ReplanTaskInDeskResponseDto {
  readonly taskId: string;
  readonly version?: number;
  readonly planVersion: number;
  readonly status?: string;
  readonly reusedStepKeys?: readonly string[];
  readonly cancelledStepKeys?: readonly string[];
  readonly addedStepKeys?: readonly string[];
  readonly invalidatedApprovalIds?: readonly string[];
  readonly summary?: string;
}

export interface PauseTaskInDeskInput {
  readonly expectedVersion: number;
  readonly reason?: string;
  readonly idempotencyKey?: string;
}

export interface PauseTaskInDeskResponseDto {
  readonly taskId: string;
  readonly version?: number;
  readonly paused?: boolean;
  readonly pausedReason?: string | null;
}

export interface ResumeTaskInDeskInput {
  readonly expectedVersion: number;
  readonly idempotencyKey?: string;
}

export interface ResumeTaskInDeskResponseDto {
  readonly taskId: string;
  readonly version?: number;
  readonly paused?: boolean;
}

export type CancelExternalActionItemDto =
  | string
  | {
      readonly actionIntentId?: string;
      readonly capabilityRef?: string;
      readonly targetRef?: string;
      readonly status?: string;
      readonly summary?: string;
    };

export interface CancelTaskInDeskInput {
  readonly expectedVersion: number;
  readonly reason?: string;
  readonly idempotencyKey?: string;
}

export interface CancelTaskInDeskResponseDto {
  readonly taskId: string;
  readonly version?: number;
  readonly status?: string;
  readonly cancelledStepKeys?: readonly string[];
  readonly alreadyCompletedStepKeys?: readonly string[];
  readonly confirmedExternalActions?: readonly CancelExternalActionItemDto[];
  readonly committedExternalActions?: readonly CancelExternalActionItemDto[];
  readonly unresolvedExternalActions?: readonly CancelExternalActionItemDto[];
  readonly invalidatedApprovalIds?: readonly string[];
}

export interface AnswerClarificationInput {
  readonly answerText: string;
  readonly attachmentIds?: readonly string[];
  readonly idempotencyKey?: string;
}

export interface AnswerClarificationResponseDto {
  readonly clarificationId: string;
  readonly taskId?: string;
  readonly stepId?: string;
  readonly status?: string;
  readonly resumed?: boolean;
}

export interface CreateTaskStepPayload {
  readonly stepKey: string;
  readonly title?: string;
  readonly executionTier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
  readonly capabilityRef?: string;
  readonly input?: Record<string, unknown>;
  readonly dependsOnStepKeys?: readonly string[];
}

export type CreateTaskApiInput =
  | {
      readonly title: string;
      readonly goal: string;
      readonly stepKey: string;
      readonly executionTier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
      readonly capabilityRef?: string;
      readonly input?: Record<string, unknown>;
      readonly acceptanceCriteria?: readonly string[];
      readonly orgId?: string | null;
      readonly requireStrictT0?: boolean;
      readonly idempotencyKey?: string;
    }
  | {
      readonly title: string;
      readonly goal: string;
      readonly acceptanceCriteria?: readonly string[];
      readonly orgId?: string | null;
      readonly requireStrictT0?: boolean;
      readonly idempotencyKey?: string;
      readonly steps: readonly CreateTaskStepPayload[];
    };

export interface CreateTaskResponseDto {
  readonly taskId: string;
  readonly version: number;
  readonly status: string;
}

export interface TransitionTaskResponseDto {
  readonly taskId: string;
  readonly status: string;
  readonly version: number;
}

export interface OutboxEventDto {
  readonly eventId: string;
  readonly companyId: string;
  readonly streamSequence: string;
  readonly eventType: string;
  readonly correlationKey: string | null;
  readonly aggregateType: string;
  readonly aggregateId: string | null;
  readonly causationCommandId: string | null;
  readonly actorPrincipalId: string | null;
  readonly payload: Record<string, unknown>;
  readonly createdAtIso: string;
}

// --- Phase 2 M2 DTOs ---

export interface OrgTreeNodeDto {
  readonly id: string;
  readonly companyId: string;
  readonly parentOrgId: string | null;
  readonly name: string;
  readonly status: 'ACTIVE' | 'SUSPENDED' | 'RETIRED';
  readonly version: number;
  readonly ownerPrincipalId: string | null;
  readonly mandate: string;
  readonly policyRef: string | null;
  readonly budgetEnvelopeId: string | null;
  readonly depth: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface OrgTreeSnapshotDto {
  readonly companyId: string;
  readonly rootOrgId: string;
  readonly nodes: readonly OrgTreeNodeDto[];
}

export interface ServiceContractDto {
  readonly serviceContractId: string;
  readonly companyId: string;
  readonly orgId: string;
  readonly capabilityRef: string;
  readonly version: number;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
  readonly requiredGrants: readonly string[];
  readonly dataReturnScope: readonly string[];
  readonly costModel: Record<string, unknown>;
  readonly acceptanceRef: string | null;
  readonly maintenanceOwnerId: string | null;
  readonly status: 'ACTIVE' | 'DEPRECATED' | 'RETIRED';
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface OrgRouteRecordDto {
  readonly orgRouteId: string;
  readonly companyId: string;
  readonly taskId: string;
  readonly routeVersion: number;
  readonly sourceOrgId: string;
  readonly sourcePrincipalId: string;
  readonly targetOrgId: string | null;
  readonly serviceContractId: string | null;
  readonly lcaOrgId: string | null;
  readonly returnToOrgId: string;
  readonly returnToPrincipalId: string;
  readonly hops: readonly string[];
  readonly dataReturnScope: readonly string[];
  readonly purpose: string;
  readonly hopCount: number;
  readonly maxHops: number;
  readonly depth: number;
  readonly maxDepth: number;
  readonly directCallUsed: boolean;
  readonly status: 'ROUTED' | 'RECOMPUTED' | 'BLOCKED' | 'RELEASED';
  readonly createdAtIso: string;
}

export interface MailboxMessageDto {
  readonly messageId: string;
  readonly receiptId: string;
  readonly companyId: string;
  readonly senderId: string;
  readonly recipientId: string;
  readonly taskId: string | null;
  readonly messageType: string;
  readonly correlationId: string | null;
  readonly routeRef: string | null;
  readonly routeVersion: number;
  readonly scopeRef: string | null;
  readonly payloadRef: string | null;
  readonly payload: Record<string, unknown>;
  readonly state: 'PENDING' | 'ACKNOWLEDGED' | 'PROCESSED' | 'REJECTED' | 'EXPIRED';
  readonly resultRef: string | null;
  readonly version: number;
  readonly isExpired: boolean;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly acknowledgedAtIso: string | null;
  readonly completedAtIso: string | null;
}

export interface HandoffRecordDto {
  readonly handoffId: string;
  readonly companyId: string;
  readonly taskId: string;
  readonly oldOwnerId: string;
  readonly newOwnerId: string;
  readonly taskVersion: number;
  readonly planRef: string | null;
  readonly packageRef: string;
  readonly packageHash: string;
  readonly acceptanceRef: string | null;
  readonly state: 'PROPOSED' | 'ACCEPTED' | 'TRANSFERRED' | 'REJECTED' | 'EXPIRED';
  readonly version: number;
  readonly isExpired: boolean;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly updatedAtIso: string;
}

export interface AgentBlueprintDto {
  readonly blueprintId: string;
  readonly companyId: string;
  readonly blueprintKey: string;
  readonly versionNum: number;
  readonly homeOrgId: string;
  readonly roleRef: string;
  readonly missionRef: string;
  readonly spec: {
    readonly gapRationale: string;
    readonly requestedGrants: readonly string[];
    readonly allowedOperations: readonly string[];
    readonly trialBudgetCapMicroUsd: string | null;
  };
  readonly touchedDomains: readonly string[];
  readonly touchesProtectedFlag: boolean;
  readonly state: 'DRAFT' | 'REVIEWING' | 'APPROVED' | 'REJECTED' | 'DEPRECATED';
  readonly stateVersion: number;
  readonly authorPrincipalId: string;
  readonly reviewerPrincipalId: string | null;
  readonly reviewNotes: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface AgentManifestDto {
  readonly manifestId: string;
  readonly blueprintId: string;
  readonly companyId: string;
  readonly manifestKey: string;
  readonly versionNum: number;
  readonly contentHash: string;
  readonly allowedOperations: readonly string[];
  readonly requiredGrants: readonly string[];
  readonly trialBudgetCapMicroUsd: string;
  readonly state:
    | 'COMPILED'
    | 'EVALUATING'
    | 'TRIAL'
    | 'ACTIVE'
    | 'DEPRECATED'
    | 'RETIRED'
    | 'REJECTED'
    | 'REVOKED';
  readonly stateVersion: number;
  readonly authorPrincipalId: string;
  readonly compilerPrincipalId: string;
  readonly evaluatorPrincipalId: string | null;
  readonly evaluationRubricRef: string | null;
  readonly releaseApproverPrincipalId: string | null;
  readonly revokerPrincipalId: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export const RETIREMENT_BLOCKER_CATEGORIES = [
  'activeConsumers',
  'unresolvedEffects',
  'openObligations',
  'unreleasedResources',
  'unsettledCosts',
  'untransferredResponsibilities',
  'unknownDependencies',
] as const;

export type RetirementBlockerCategory = (typeof RETIREMENT_BLOCKER_CATEGORIES)[number];

export interface AgentRetirementReadinessDto {
  readonly companyId: string;
  readonly agentPrincipalId: string;
  readonly agentLifecycle: 'CREATED' | 'ACTIVE' | 'SUSPENDED' | 'QUARANTINED' | 'RETIRED';
  readonly active: boolean;
  readonly ready: boolean;
  readonly blockingCategories: readonly RetirementBlockerCategory[];
  readonly totalBlockers: number;
  readonly counts: Readonly<Record<RetirementBlockerCategory, number>>;
}

const MICRO_USD_PER_USD = 1_000_000n;

/**
 * Formats an integer micro-USD string using exact `BigInt` math (no float rounding).
 */
export function formatMicroUsdString(rawMicroUsd: string): string {
  try {
    const val = BigInt(rawMicroUsd);
    const negative = val < 0n;
    const abs = negative ? -val : val;
    const whole = abs / MICRO_USD_PER_USD;
    const frac = (abs % MICRO_USD_PER_USD).toString().padStart(6, '0');
    return `${negative ? '-' : ''}$${whole.toString()}.${frac}`;
  } catch {
    return rawMicroUsd;
  }
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `opc-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function throwApiError(response: Response, fallbackMessage: string): Promise<never> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText || fallbackMessage;
  let details: unknown;
  try {
    const parsed = (await response.json()) as ApiErrorBody;
    if (parsed.error?.code !== undefined) {
      code = parsed.error.code;
    }
    if (parsed.error?.message !== undefined) {
      message = parsed.error.message;
    }
    if (parsed.error?.details !== undefined) {
      details = parsed.error.details;
    }
  } catch {
    // keep fallback status text
  }
  throw new OpcApiError(response.status, code, message, details);
}

async function requestJson<T>(
  path: string,
  token: string,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    headers,
  });

  if (!response.ok) {
    await throwApiError(response, 'Request failed');
  }

  return (await response.json()) as T;
}

export async function fetchOverview(token: string, signal?: AbortSignal): Promise<OverviewDto> {
  return await requestJson<OverviewDto>('/api/overview', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchModelCatalog(
  token: string,
  signal?: AbortSignal,
): Promise<ModelCatalogDto> {
  return await requestJson<ModelCatalogDto>('/api/models', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchPendingApprovals(
  token: string,
  signal?: AbortSignal,
): Promise<readonly PendingApprovalDto[]> {
  const data = await requestJson<{ readonly approvals: readonly PendingApprovalDto[] }>(
    '/api/approvals/pending',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.approvals;
}

export async function fetchApprovalHistoryApi(
  token: string,
  opts?: {
    readonly category?: 'all' | ApprovalHistoryCategory;
    readonly limit?: number;
    readonly taskId?: string;
  },
  signal?: AbortSignal,
): Promise<ApprovalHistoryResponseDto> {
  const params = new URLSearchParams();
  if (opts?.category !== undefined) {
    params.set('category', opts.category);
  }
  if (opts?.limit !== undefined && Number.isFinite(opts.limit)) {
    params.set('limit', String(Math.max(1, Math.trunc(opts.limit))));
  }
  if (opts?.taskId !== undefined && opts.taskId.trim().length > 0) {
    params.set('taskId', opts.taskId.trim());
  }
  const query = params.toString();
  const path = query.length > 0 ? `/api/approvals/history?${query}` : '/api/approvals/history';
  return await requestJson<ApprovalHistoryResponseDto>(path, token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export function parseSseFrames(rawText: string): OutboxEventDto[] {
  const events: OutboxEventDto[] = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (block.trim().length === 0) {
      continue;
    }
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(':')) {
        continue;
      }
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) {
      continue;
    }
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as OutboxEventDto;
      if (typeof parsed.eventId === 'string' && typeof parsed.eventType === 'string') {
        events.push(parsed);
      }
    } catch {
      // ignore non-JSON SSE control frames
    }
  }
  return events;
}

export async function fetchRecentEvents(
  token: string,
  limit = 50,
  afterSeq = '0',
  signal?: AbortSignal,
): Promise<readonly OutboxEventDto[]> {
  const params = new URLSearchParams({
    once: '1',
    afterSeq,
    limit: String(limit),
  });
  const response = await fetch(`/api/events/stream?${params.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
    ...(signal !== undefined ? { signal } : {}),
  });

  if (!response.ok) {
    await throwApiError(response, 'Failed to stream events');
  }

  const text = await response.text();
  return parseSseFrames(text);
}

/**
 * Maps technical API/network errors to calm, redacted Chinese business messages
 * for User View (never exposing raw error codes, stack traces, or JSON details).
 */
export function formatUserFacingError(err: unknown): string {
  if (err instanceof OpcApiError) {
    if (err.status === 401 || err.code === 'UNAUTHORIZED') {
      return '登录凭据已失效或未授权，请重新连接。';
    }
    if (err.status === 403 || err.code === 'FORBIDDEN') {
      return '当前账号暂无执行该操作的权限。';
    }
    if (
      err.status === 404 ||
      err.code === 'NOT_FOUND' ||
      err.code === 'NOT_FOUND_OR_FORBIDDEN'
    ) {
      return '未找到对应内容，可能已更新或无权查看。';
    }
    if (err.code === 'COMPANY_STOPPED') {
      return '公司当前处于暂停状态，恢复运行后可继续操作。';
    }
    if (err.code === 'CONFLICT_CAS') {
      return '最新状态已发生变化，请刷新后查看最新内容再操作。';
    }
    if (err.code === 'IDEMPOTENCY_CONFLICT') {
      return '该操作已提交或存在状态冲突，请刷新后核对最新进度。';
    }
    if (err.code === 'INVALID_STATE_TRANSITION') {
      return '当前任务状态暂不支持该操作，请刷新后查看最新进展。';
    }
    if (err.status === 413 || err.code === 'PAYLOAD_TOO_LARGE' || err.code === 'FILE_TOO_LARGE') {
      return '上传文件超出大小限制，请压缩或精简后再试。';
    }
    if (err.status === 415 || err.code === 'UNSUPPORTED_MEDIA_TYPE') {
      return '暂不支持该文件格式，请更换为常见图片、音视频或文档格式。';
    }
    if (err.status === 400 || err.code === 'VALIDATION_ERROR') {
      return '填写的内容格式不完整或存在冲突，请检查后重试。';
    }
    if (
      err.status === 429 ||
      err.code === 'QUOTA_EXCEEDED' ||
      err.code === 'RESOURCE_BUSY' ||
      err.code === 'BUDGET_EXCEEDED'
    ) {
      return '当前处理资源较繁忙或额度不足，请稍后再试。';
    }
    return '服务暂时繁忙或处理未完成，请稍后重试。';
  }
  return '网络连接波动或请求未能完成，请稍后重试。';
}

export async function fetchSessionIdentity(
  token: string,
  signal?: AbortSignal,
): Promise<SessionIdentityDto> {
  return await requestJson<SessionIdentityDto>('/api/session', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchTaskDetail(
  token: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskDetailDto> {
  return await requestJson<TaskDetailDto>(`/api/tasks/${encodeURIComponent(taskId)}`, token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchTaskDeliverablesUser(
  token: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskDeliverablesUserDto> {
  return await requestJson<TaskDeliverablesUserDto>(
    `/api/tasks/${encodeURIComponent(taskId)}/deliverables?audience=user`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

export async function fetchTaskDeliverablesOps(
  token: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskDeliverablesOpsDto> {
  return await requestJson<TaskDeliverablesOpsDto>(
    `/api/tasks/${encodeURIComponent(taskId)}/deliverables?audience=ops`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

export async function normalizeFounderProposalApi(
  token: string,
  input: NormalizeFounderProposalInput,
  signal?: AbortSignal,
): Promise<NormalizedFounderProposalDto> {
  const data = await requestJson<{ readonly proposal: NormalizedFounderProposalDto }>(
    '/api/founder-desk/normalize-proposal',
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify(input),
    },
  );
  return data.proposal;
}

export async function sendFounderDeskChatApi(
  token: string,
  input: SendFounderDeskChatInput,
  signal?: AbortSignal,
): Promise<FounderDeskChatResponseDto> {
  return await requestJson<FounderDeskChatResponseDto>('/api/founder-desk/chat', token, {
    method: 'POST',
    ...(signal !== undefined ? { signal } : {}),
    body: JSON.stringify({
      requestId: input.requestId,
      messages: input.messages,
      ...(input.preferredIntensity !== undefined
        ? { preferredIntensity: input.preferredIntensity }
        : {}),
      ...(input.focusTaskId !== undefined && input.focusTaskId.trim().length > 0
        ? { focusTaskId: input.focusTaskId.trim() }
        : {}),
      ...(input.focusStepId !== undefined && input.focusStepId.trim().length > 0
        ? { focusStepId: input.focusStepId.trim() }
        : {}),
      ...(input.threadId !== undefined && input.threadId.trim().length > 0
        ? { threadId: input.threadId.trim() }
        : {}),
      ...(input.attachmentIds !== undefined && input.attachmentIds.length > 0
        ? { attachmentIds: input.attachmentIds }
        : {}),
      ...(input.answerClarificationId !== undefined && input.answerClarificationId.trim().length > 0
        ? { answerClarificationId: input.answerClarificationId.trim() }
        : {}),
    }),
  });
}

export async function listFounderThreadsApi(
  token: string,
  options?: {
    readonly q?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly signal?: AbortSignal;
  },
): Promise<ListFounderThreadsResponseDto> {
  const params = new URLSearchParams();
  if (options?.q !== undefined && options.q.trim().length > 0) {
    params.set('q', options.q.trim());
  }
  params.set('limit', String(options?.limit ?? 50));
  params.set('offset', String(options?.offset ?? 0));
  return await requestJson<ListFounderThreadsResponseDto>(
    `/api/founder-desk/threads?${params.toString()}`,
    token,
    {
      method: 'GET',
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    },
  );
}

export async function createOrOpenFounderThreadApi(
  token: string,
  input:
    | { readonly kind: 'inbox'; readonly archivePrevious?: boolean }
    | { readonly kind: 'task'; readonly taskId: string },
  signal?: AbortSignal,
): Promise<FounderThreadSummaryDto> {
  const body =
    input.kind === 'inbox'
      ? {
          kind: 'inbox',
          ...(input.archivePrevious !== undefined
            ? { archivePrevious: input.archivePrevious }
            : {}),
        }
      : {
          kind: 'task',
          taskId: input.taskId,
        };
  const data = await requestJson<{ readonly thread: FounderThreadSummaryDto }>(
    '/api/founder-desk/threads',
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify(body),
    },
  );
  return data.thread;
}

export async function fetchThreadMessagesApi(
  token: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<ThreadMessagesResponseDto> {
  return await requestJson<ThreadMessagesResponseDto>(
    `/api/founder-desk/threads/${encodeURIComponent(threadId)}/messages`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

interface UploadProgressEventLike {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}

interface XmlHttpRequestLike {
  readonly status: number;
  readonly statusText: string;
  readonly responseText: string;
  readonly upload: {
    onprogress: ((evt: UploadProgressEventLike) => void) | null;
  };
  onabort: (() => void) | null;
  onerror: (() => void) | null;
  onload: (() => void) | null;
  open(method: string, url: string, async?: boolean): void;
  setRequestHeader(name: string, value: string): void;
  send(body: Blob): void;
  abort(): void;
}

type XmlHttpRequestCtor = new () => XmlHttpRequestLike;

export function uploadFounderAttachmentApi(
  token: string,
  file: File,
  options?: {
    readonly threadId?: string;
    readonly taskId?: string;
    readonly onProgress?: (pct: number) => void;
    readonly signal?: AbortSignal;
  },
): Promise<MediaAttachmentPublicDto> {
  const XhrCtor = (globalThis as { readonly XMLHttpRequest?: XmlHttpRequestCtor }).XMLHttpRequest;
  if (XhrCtor === undefined) {
    return (async (): Promise<MediaAttachmentPublicDto> => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'X-OPC-Filename': encodeURIComponent(file.name || 'attachment'),
        'X-OPC-Mime-Type': file.type || 'application/octet-stream',
      };
      if (options?.threadId !== undefined && options.threadId.trim().length > 0) {
        headers['X-OPC-Thread-Id'] = options.threadId.trim();
      }
      if (options?.taskId !== undefined && options.taskId.trim().length > 0) {
        headers['X-OPC-Task-Id'] = options.taskId.trim();
      }
      const res = await fetch('/api/founder-desk/attachments', {
        method: 'POST',
        headers,
        body: file,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      });
      const text = await res.text();
      if (!res.ok) {
        let code = `HTTP_${res.status}`;
        let message = `Request failed (${res.status})`;
        let details: unknown;
        try {
          const parsed = JSON.parse(text) as ApiErrorBody;
          if (parsed.error?.code) code = parsed.error.code;
          if (parsed.error?.message) message = parsed.error.message;
          details = parsed.error?.details;
        } catch {
          // keep fallback
        }
        throw new OpcApiError(res.status, code, message, details);
      }
      options?.onProgress?.(100);
      const parsed = JSON.parse(text) as { readonly attachment?: MediaAttachmentPublicDto };
      if (parsed.attachment === undefined) {
        throw new Error('Invalid attachment upload response');
      }
      return parsed.attachment;
    })();
  }

  return new Promise<MediaAttachmentPublicDto>((resolve, reject) => {
    const signal = options?.signal;
    if (signal?.aborted) {
      reject(createAbortError('Upload aborted'));
      return;
    }

    const xhr = new XhrCtor();
    let settled = false;

    const cleanup = (): void => {
      if (signal !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finishResolve = (value: MediaAttachmentPublicDto): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = (): void => {
      try {
        xhr.abort();
      } catch {
        // ignore abort exceptions
      }
      finishReject(createAbortError('Upload aborted'));
    };

    if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.open('POST', '/api/founder-desk/attachments', true);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-OPC-Filename', encodeURIComponent(file.name || 'attachment'));
    xhr.setRequestHeader('X-OPC-Mime-Type', file.type || 'application/octet-stream');
    if (options?.threadId !== undefined && options.threadId.trim().length > 0) {
      xhr.setRequestHeader('X-OPC-Thread-Id', options.threadId.trim());
    }
    if (options?.taskId !== undefined && options.taskId.trim().length > 0) {
      xhr.setRequestHeader('X-OPC-Task-Id', options.taskId.trim());
    }

    xhr.upload.onprogress = (evt: UploadProgressEventLike): void => {
      if (evt.lengthComputable && evt.total > 0) {
        const pct = Math.min(100, Math.max(0, Math.round((evt.loaded / evt.total) * 100)));
        options?.onProgress?.(pct);
      }
    };

    xhr.onabort = (): void => {
      finishReject(createAbortError('Upload aborted'));
    };

    xhr.onerror = (): void => {
      finishReject(new Error('Network error while uploading attachment'));
    };

    xhr.onload = (): void => {
      if (xhr.status >= 200 && xhr.status < 300) {
        options?.onProgress?.(100);
        try {
          const parsed = JSON.parse(xhr.responseText) as {
            readonly attachment?: MediaAttachmentPublicDto;
          };
          if (parsed.attachment === undefined) {
            finishReject(new Error('Invalid attachment upload response'));
            return;
          }
          finishResolve(parsed.attachment);
        } catch (parseErr: unknown) {
          finishReject(parseErr);
        }
        return;
      }

      let code = `HTTP_${xhr.status}`;
      let message = xhr.statusText || 'Upload failed';
      let details: unknown;
      try {
        const parsed = JSON.parse(xhr.responseText) as ApiErrorBody;
        if (parsed.error?.code !== undefined) {
          code = parsed.error.code;
        }
        if (parsed.error?.message !== undefined) {
          message = parsed.error.message;
        }
        if (parsed.error?.details !== undefined) {
          details = parsed.error.details;
        }
      } catch {
        // keep status text fallback
      }
      finishReject(new OpcApiError(xhr.status, code, message, details));
    };

    xhr.send(file);
  });
}

export async function issueMediaStreamTicketApi(
  token: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<MediaStreamTicketDto> {
  return await requestJson<MediaStreamTicketDto>(
    `/api/media/${encodeURIComponent(attachmentId)}/stream-ticket`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

export async function dispatchProposalInThreadApi(
  token: string,
  threadId: string,
  input: DispatchProposalInThreadInput,
  signal?: AbortSignal,
): Promise<DispatchProposalInThreadResponseDto> {
  return await requestJson<DispatchProposalInThreadResponseDto>(
    `/api/founder-desk/threads/${encodeURIComponent(threadId)}/dispatch-proposal`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        sourceMessageId: input.sourceMessageId,
        proposalId: input.proposalId,
        draft: input.draft,
        ...(input.attachmentIds !== undefined && input.attachmentIds.length > 0
          ? { attachmentIds: input.attachmentIds }
          : {}),
      }),
    },
  );
}

export async function replanTaskInDeskApi(
  token: string,
  taskId: string,
  body: ReplanTaskInDeskInput,
  signal?: AbortSignal,
): Promise<ReplanTaskInDeskResponseDto> {
  return await requestJson<ReplanTaskInDeskResponseDto>(
    `/api/founder-desk/tasks/${encodeURIComponent(taskId)}/replan`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        ...(body.revisionId !== undefined && body.revisionId.trim().length > 0
          ? { revisionId: body.revisionId.trim() }
          : {}),
        expectedVersion: body.expectedVersion,
        expectedPlanVersion: body.expectedPlanVersion,
        changeSummary: body.changeSummary,
        ...(body.newGoal !== undefined && body.newGoal !== null
          ? { newGoal: body.newGoal }
          : {}),
        ...(body.newAcceptanceCriteria !== undefined
          ? { newAcceptanceCriteria: body.newAcceptanceCriteria }
          : {}),
        ...(body.reuseStepKeys !== undefined ? { reuseStepKeys: body.reuseStepKeys } : {}),
        ...(body.cancelStepKeys !== undefined ? { cancelStepKeys: body.cancelStepKeys } : {}),
        ...(body.supersedeStepKeys !== undefined
          ? { supersedeStepKeys: body.supersedeStepKeys }
          : {}),
        ...(body.addSteps !== undefined ? { addSteps: body.addSteps } : {}),
        ...(body.invalidateAllPendingApprovals !== undefined
          ? { invalidateAllPendingApprovals: body.invalidateAllPendingApprovals }
          : {}),
        idempotencyKey: body.idempotencyKey ?? newIdempotencyKey(),
      }),
    },
  );
}

export async function pauseTaskInDeskApi(
  token: string,
  taskId: string,
  body: PauseTaskInDeskInput,
  signal?: AbortSignal,
): Promise<PauseTaskInDeskResponseDto> {
  return await requestJson<PauseTaskInDeskResponseDto>(
    `/api/founder-desk/tasks/${encodeURIComponent(taskId)}/pause`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        expectedVersion: body.expectedVersion,
        ...(body.reason !== undefined && body.reason.trim().length > 0
          ? { reason: body.reason.trim() }
          : {}),
        idempotencyKey: body.idempotencyKey ?? newIdempotencyKey(),
      }),
    },
  );
}

export async function resumeTaskInDeskApi(
  token: string,
  taskId: string,
  body: ResumeTaskInDeskInput,
  signal?: AbortSignal,
): Promise<ResumeTaskInDeskResponseDto> {
  return await requestJson<ResumeTaskInDeskResponseDto>(
    `/api/founder-desk/tasks/${encodeURIComponent(taskId)}/resume`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        expectedVersion: body.expectedVersion,
        idempotencyKey: body.idempotencyKey ?? newIdempotencyKey(),
      }),
    },
  );
}

export async function cancelTaskInDeskApi(
  token: string,
  taskId: string,
  body: CancelTaskInDeskInput,
  signal?: AbortSignal,
): Promise<CancelTaskInDeskResponseDto> {
  return await requestJson<CancelTaskInDeskResponseDto>(
    `/api/founder-desk/tasks/${encodeURIComponent(taskId)}/cancel`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        expectedVersion: body.expectedVersion,
        ...(body.reason !== undefined && body.reason.trim().length > 0
          ? { reason: body.reason.trim() }
          : {}),
        idempotencyKey: body.idempotencyKey ?? newIdempotencyKey(),
      }),
    },
  );
}

export async function answerClarificationApi(
  token: string,
  clarificationId: string,
  body: AnswerClarificationInput,
  signal?: AbortSignal,
): Promise<AnswerClarificationResponseDto> {
  return await requestJson<AnswerClarificationResponseDto>(
    `/api/founder-desk/clarifications/${encodeURIComponent(clarificationId)}/answer`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        answerText: body.answerText,
        ...(body.attachmentIds !== undefined && body.attachmentIds.length > 0
          ? { attachmentIds: body.attachmentIds }
          : {}),
        idempotencyKey: body.idempotencyKey ?? newIdempotencyKey(),
      }),
    },
  );
}

export async function approvePendingAction(
  token: string,
  approvalId: string,
  expectedParamsHash: string,
  reason?: string,
): Promise<void> {
  await requestJson(`/api/approvals/${encodeURIComponent(approvalId)}/approve`, token, {
    method: 'POST',
    body: JSON.stringify({
      expectedParamsHash,
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function approvePendingActionByReviewRef(
  token: string,
  approvalId: string,
  reviewRef: string,
  options?: {
    readonly reason?: string;
    readonly idempotencyKey?: string;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  await requestJson(`/api/approvals/${encodeURIComponent(approvalId)}/approve`, token, {
    method: 'POST',
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    body: JSON.stringify({
      reviewRef,
      ...(options?.reason !== undefined && options.reason.trim().length > 0
        ? { reason: options.reason.trim() }
        : {}),
      idempotencyKey: options?.idempotencyKey ?? newIdempotencyKey(),
    }),
  });
}

export async function updateQuotaPolicy(
  token: string,
  input: {
    readonly expectedVersion: number;
    readonly maxAgents: number;
    readonly maxRequests: number;
    readonly maxQueued: number;
    readonly maxWaitMs: number;
  },
): Promise<void> {
  await requestJson('/api/quota', token, {
    method: 'PUT',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export interface StopCompanyResponseDto {
  readonly companyId: string;
  readonly stopped: boolean;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly reason?: string | null | undefined;
  readonly commandId?: string | undefined;
  readonly replayed?: boolean | undefined;
}

export interface RearmCompanyResponseDto {
  readonly companyId: string;
  readonly stopped: boolean;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly approvalRef?: string | undefined;
  readonly reconciliationInventoryRef?: string | null | undefined;
  readonly reason?: string | null | undefined;
  readonly commandId?: string | undefined;
  readonly replayed?: boolean | undefined;
}

export async function stopCompanyApi(
  token: string,
  reason?: string,
): Promise<StopCompanyResponseDto> {
  return await requestJson<StopCompanyResponseDto>('/api/company/stop', token, {
    method: 'POST',
    body: JSON.stringify({
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function rearmCompanyApi(
  token: string,
  expectedStopEpoch: number,
  approvalRef: string,
  options?: {
    readonly expectedRecoveryEpoch?: number;
    readonly reconciliationInventoryRef?: string;
    readonly reason?: string;
  },
): Promise<RearmCompanyResponseDto> {
  return await requestJson<RearmCompanyResponseDto>('/api/company/rearm', token, {
    method: 'POST',
    body: JSON.stringify({
      expectedStopEpoch,
      ...(options?.expectedRecoveryEpoch !== undefined
        ? { expectedRecoveryEpoch: options.expectedRecoveryEpoch }
        : {}),
      approvalRef,
      ...(options?.reconciliationInventoryRef !== undefined &&
      options.reconciliationInventoryRef.trim().length > 0
        ? { reconciliationInventoryRef: options.reconciliationInventoryRef.trim() }
        : {}),
      ...(options?.reason !== undefined && options.reason.trim().length > 0
        ? { reason: options.reason.trim() }
        : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function createTaskApi(
  token: string,
  input: CreateTaskApiInput,
  signal?: AbortSignal,
): Promise<CreateTaskResponseDto> {
  const steps: readonly CreateTaskStepPayload[] =
    'steps' in input
      ? input.steps
      : [
          {
            stepKey: input.stepKey,
            title: input.title,
            executionTier: input.executionTier,
            ...(input.capabilityRef !== undefined ? { capabilityRef: input.capabilityRef } : {}),
            ...(input.input !== undefined ? { input: input.input } : {}),
          },
        ];

  return await requestJson<CreateTaskResponseDto>('/api/tasks', token, {
    method: 'POST',
    ...(signal !== undefined ? { signal } : {}),
    body: JSON.stringify({
      title: input.title,
      goal: input.goal,
      ...(input.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: input.acceptanceCriteria }
        : {}),
      ...(input.orgId !== undefined && input.orgId !== null ? { orgId: input.orgId } : {}),
      ...(input.requireStrictT0 === true ? { requireStrictT0: true } : {}),
      idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
      steps: steps.map((step) => ({
        stepKey: step.stepKey,
        ...(step.title !== undefined ? { title: step.title } : {}),
        executionTier: step.executionTier,
        ...(step.capabilityRef !== undefined && step.capabilityRef.trim().length > 0
          ? { capabilityRef: step.capabilityRef.trim() }
          : {}),
        ...(step.input !== undefined ? { input: step.input } : {}),
        ...(step.dependsOnStepKeys !== undefined && step.dependsOnStepKeys.length > 0
          ? { dependsOnStepKeys: step.dependsOnStepKeys }
          : {}),
      })),
    }),
  });
}

export async function transitionTaskApi(
  token: string,
  taskId: string,
  targetStatus: string,
  expectedVersion: number,
  options?: {
    readonly idempotencyKey?: string;
    readonly reason?: string;
    readonly signal?: AbortSignal;
  },
): Promise<TransitionTaskResponseDto> {
  return await requestJson<TransitionTaskResponseDto>(
    `/api/tasks/${encodeURIComponent(taskId)}/transition`,
    token,
    {
      method: 'POST',
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      body: JSON.stringify({
        targetStatus,
        expectedVersion,
        ...(options?.reason !== undefined && options.reason.trim().length > 0
          ? { reason: options.reason.trim() }
          : {}),
        idempotencyKey: options?.idempotencyKey ?? newIdempotencyKey(),
      }),
    },
  );
}

export async function verifyStepApi(
  token: string,
  stepId: string,
  verdict: 'PASS' | 'RETRY' | 'FAIL',
  evidenceRef: string,
  options?: {
    readonly expectedResultId?: string;
    readonly idempotencyKey?: string;
    readonly notes?: string;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  await requestJson(`/api/steps/${encodeURIComponent(stepId)}/verify`, token, {
    method: 'POST',
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    body: JSON.stringify({
      verdict,
      evidenceRef,
      ...(options?.expectedResultId !== undefined
        ? { expectedResultId: options.expectedResultId }
        : {}),
      ...(options?.notes !== undefined && options.notes.trim().length > 0
        ? { notes: options.notes.trim() }
        : {}),
      idempotencyKey: options?.idempotencyKey ?? newIdempotencyKey(),
    }),
  });
}

// --- Phase 2 M2 API Helpers ---

export async function fetchOrgTree(
  token: string,
  signal?: AbortSignal,
): Promise<OrgTreeSnapshotDto> {
  return await requestJson<OrgTreeSnapshotDto>('/api/org/tree', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function installOrgBlueprintApi(token: string): Promise<void> {
  await requestJson('/api/org/blueprint/install', token, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey() }),
  });
}

export async function createOrgNodeApi(
  token: string,
  input: {
    readonly parentOrgId: string;
    readonly name: string;
    readonly mandate?: string;
  },
): Promise<void> {
  await requestJson('/api/org/nodes', token, {
    method: 'POST',
    body: JSON.stringify({
      parentOrgId: input.parentOrgId,
      name: input.name,
      ...(input.mandate !== undefined && input.mandate.trim().length > 0
        ? { mandate: input.mandate.trim() }
        : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function reparentOrgNodeApi(
  token: string,
  targetOrgId: string,
  newParentOrgId: string,
  expectedVersion: number,
): Promise<void> {
  await requestJson(`/api/org/nodes/${encodeURIComponent(targetOrgId)}/reparent`, token, {
    method: 'POST',
    body: JSON.stringify({
      newParentOrgId,
      expectedVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchServiceContracts(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ServiceContractDto[]> {
  const data = await requestJson<{ readonly services: readonly ServiceContractDto[] }>(
    '/api/org/services',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.services;
}

export async function registerServiceContractApi(
  token: string,
  input: {
    readonly orgId: string;
    readonly capabilityRef: string;
    readonly version: number;
    readonly requiredGrants: readonly string[];
    readonly dataReturnScope: readonly string[];
  },
): Promise<void> {
  await requestJson('/api/org/services', token, {
    method: 'POST',
    body: JSON.stringify({
      orgId: input.orgId,
      capabilityRef: input.capabilityRef,
      version: input.version,
      requiredGrants: input.requiredGrants,
      dataReturnScope: input.dataReturnScope,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchOrgRoutes(
  token: string,
  signal?: AbortSignal,
): Promise<readonly OrgRouteRecordDto[]> {
  const data = await requestJson<{ readonly routes: readonly OrgRouteRecordDto[] }>(
    '/api/org/routes',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.routes;
}

export async function routeOrgRequestApi(
  token: string,
  input: {
    readonly taskId: string;
    readonly sourceOrgId: string;
    readonly capabilityRef: string;
    readonly purpose: string;
    readonly returnToOrgId: string;
    readonly dataReturnScope: readonly string[];
  },
): Promise<void> {
  await requestJson('/api/org/route', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function recomputeOrgRouteApi(token: string, orgRouteId: string): Promise<void> {
  await requestJson(`/api/org/routes/${encodeURIComponent(orgRouteId)}/recompute`, token, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey() }),
  });
}

export async function fetchMailboxMessages(
  token: string,
  includeExpired = false,
  signal?: AbortSignal,
): Promise<readonly MailboxMessageDto[]> {
  const params = new URLSearchParams();
  if (includeExpired) {
    params.set('includeExpired', '1');
  }
  const suffix = params.toString();
  const data = await requestJson<{ readonly messages: readonly MailboxMessageDto[] }>(
    `/api/mailbox${suffix.length > 0 ? `?${suffix}` : ''}`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.messages;
}

export async function ackMailboxMessageApi(
  token: string,
  receiptId: string,
  expectedVersion?: number,
): Promise<void> {
  await requestJson(`/api/mailbox/${encodeURIComponent(receiptId)}/ack`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function processMailboxMessageApi(
  token: string,
  receiptId: string,
  decision: 'PROCESSED' | 'REJECTED',
  resultRef: string,
  expectedVersion?: number,
): Promise<void> {
  await requestJson(`/api/mailbox/${encodeURIComponent(receiptId)}/process`, token, {
    method: 'POST',
    body: JSON.stringify({
      decision,
      resultRef,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchHandoffs(
  token: string,
  signal?: AbortSignal,
): Promise<readonly HandoffRecordDto[]> {
  const data = await requestJson<{ readonly handoffs: readonly HandoffRecordDto[] }>(
    '/api/handoffs',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.handoffs;
}

export async function acceptHandoffApi(
  token: string,
  handoffId: string,
  acceptanceRef: string,
): Promise<void> {
  await requestJson(`/api/handoffs/${encodeURIComponent(handoffId)}/accept`, token, {
    method: 'POST',
    body: JSON.stringify({
      acceptanceRef,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function commitHandoffApi(token: string, handoffId: string): Promise<void> {
  await requestJson(`/api/handoffs/${encodeURIComponent(handoffId)}/commit`, token, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey() }),
  });
}

export async function rejectHandoffApi(
  token: string,
  handoffId: string,
  reason?: string,
): Promise<void> {
  await requestJson(`/api/handoffs/${encodeURIComponent(handoffId)}/reject`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchBlueprints(
  token: string,
  signal?: AbortSignal,
): Promise<readonly AgentBlueprintDto[]> {
  const data = await requestJson<{ readonly blueprints: readonly AgentBlueprintDto[] }>(
    '/api/hr/blueprints',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.blueprints;
}

export async function proposeBlueprintApi(
  token: string,
  input: {
    readonly blueprintKey: string;
    readonly homeOrgId: string;
    readonly roleRef: string;
    readonly missionRef: string;
    readonly gapRationale: string;
    readonly costComparison: string;
    readonly requestedGrants: readonly string[];
    readonly allowedOperations: readonly string[];
    readonly touchedDomains: readonly string[];
    readonly trialBudgetCapMicroUsd?: string;
  },
): Promise<void> {
  await requestJson('/api/hr/blueprints', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function reviewBlueprintApi(
  token: string,
  blueprintId: string,
  decision: 'APPROVE' | 'REJECT',
  expectedStateVersion: number,
  notes?: string,
): Promise<void> {
  await requestJson(`/api/hr/blueprints/${encodeURIComponent(blueprintId)}/review`, token, {
    method: 'POST',
    body: JSON.stringify({
      decision,
      expectedStateVersion,
      ...(notes !== undefined && notes.trim().length > 0 ? { notes: notes.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function compileManifestApi(token: string, blueprintId: string): Promise<void> {
  await requestJson(`/api/hr/blueprints/${encodeURIComponent(blueprintId)}/compile`, token, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey() }),
  });
}

export async function fetchManifests(
  token: string,
  signal?: AbortSignal,
): Promise<readonly AgentManifestDto[]> {
  const data = await requestJson<{ readonly manifests: readonly AgentManifestDto[] }>(
    '/api/hr/manifests',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.manifests;
}

export async function evaluateManifestApi(
  token: string,
  manifestId: string,
  decision: 'PASS_TO_TRIAL' | 'REJECT',
  expectedStateVersion: number,
  rubricRef: string,
): Promise<void> {
  await requestJson(`/api/hr/manifests/${encodeURIComponent(manifestId)}/evaluate`, token, {
    method: 'POST',
    body: JSON.stringify({
      decision,
      expectedStateVersion,
      rubricRef,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function startManifestTrialApi(
  token: string,
  manifestId: string,
  agentName: string,
): Promise<void> {
  await requestJson(`/api/hr/manifests/${encodeURIComponent(manifestId)}/trial`, token, {
    method: 'POST',
    body: JSON.stringify({
      agentName,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function activateManifestApi(
  token: string,
  manifestId: string,
  expectedStateVersion: number,
): Promise<void> {
  await requestJson(`/api/hr/manifests/${encodeURIComponent(manifestId)}/activate`, token, {
    method: 'POST',
    body: JSON.stringify({
      expectedStateVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function deprecateManifestApi(
  token: string,
  manifestId: string,
  expectedStateVersion: number,
): Promise<void> {
  await requestJson(`/api/hr/manifests/${encodeURIComponent(manifestId)}/deprecate`, token, {
    method: 'POST',
    body: JSON.stringify({
      expectedStateVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function retireManifestApi(
  token: string,
  manifestId: string,
  expectedStateVersion: number,
): Promise<void> {
  await requestJson(`/api/hr/manifests/${encodeURIComponent(manifestId)}/retire`, token, {
    method: 'POST',
    body: JSON.stringify({
      expectedStateVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function revokeManifestApi(
  token: string,
  manifestId: string,
  expectedStateVersion: number,
  reason?: string,
): Promise<void> {
  await requestJson(`/api/hr/manifests/${encodeURIComponent(manifestId)}/revoke`, token, {
    method: 'POST',
    body: JSON.stringify({
      expectedStateVersion,
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchRetirementReadiness(
  token: string,
  agentPrincipalId: string,
  unknownDependencies = 0,
  signal?: AbortSignal,
): Promise<AgentRetirementReadinessDto> {
  const params = new URLSearchParams();
  if (unknownDependencies > 0) {
    params.set('unknownDependencies', String(unknownDependencies));
  }
  const suffix = params.toString();
  return await requestJson<AgentRetirementReadinessDto>(
    `/api/hr/agents/${encodeURIComponent(agentPrincipalId)}/retirement-check${suffix.length > 0 ? `?${suffix}` : ''}`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

export async function transitionAgentLifecycleApi(
  token: string,
  agentPrincipalId: string,
  targetLifecycle: 'ACTIVE' | 'SUSPENDED' | 'QUARANTINED' | 'RETIRED',
  unknownDependencies = 0,
  reason?: string,
): Promise<void> {
  await requestJson(`/api/hr/agents/${encodeURIComponent(agentPrincipalId)}/lifecycle`, token, {
    method: 'POST',
    body: JSON.stringify({
      targetLifecycle,
      ...(unknownDependencies > 0 ? { unknownDependencies } : {}),
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

// --- Phase 3 M3 DTOs & API Helpers ---

export const MEMORY_KINDS_LIST = [
  'working',
  'short_term',
  'episodic',
  'semantic',
  'procedural',
  'relational',
  'prospective',
  'decision',
  'failure',
  'self',
] as const;

export type MemoryKindDto = (typeof MEMORY_KINDS_LIST)[number];

export const EPISTEMIC_TYPES_LIST = [
  'Fact',
  'Observation',
  'Hypothesis',
  'Belief',
  'Prediction',
  'Decision',
  'Policy',
] as const;

export type EpistemicTypeDto = (typeof EPISTEMIC_TYPES_LIST)[number];

export const CAPABILITY_KINDS_LIST = [
  'Agent',
  'Model',
  'Tool',
  'Skill',
  'Workflow',
  'Runtime',
  'Knowledge',
  'Strategy',
] as const;

export type CapabilityKindDto = (typeof CAPABILITY_KINDS_LIST)[number];

export const CHANGE_DECISIONS_LIST = ['REJECT', 'CANARY', 'PROMOTE', 'REVOKE'] as const;
export type ChangeDecisionDtoType = (typeof CHANGE_DECISIONS_LIST)[number];

export interface MemoryRevisionDto {
  readonly memoryId: string;
  readonly revisionId: string;
  readonly companyId: string;
  readonly ownerPrincipalId: string;
  readonly orgId: string | null;
  readonly scopeRef: string;
  readonly factKey: string | null;
  readonly purpose: string;
  readonly version: number;
  readonly previousVersion: number | null;
  readonly kind: MemoryKindDto;
  readonly epistemicType: EpistemicTypeDto;
  readonly status: 'CANDIDATE' | 'VERIFIED' | 'PROMOTED' | 'INVALIDATED' | 'ARCHIVED' | 'DELETED';
  readonly title: string;
  readonly contentText: string;
  readonly contentRef: string | null;
  readonly contentHash: string;
  readonly sourceRef: string;
  readonly rightsRef: string;
  readonly proposerPrincipalId: string;
  readonly evidenceRefs: readonly string[];
  readonly validFromIso: string;
  readonly validUntilIso: string | null;
  readonly recordedAtIso: string;
  readonly verificationId: string | null;
  readonly verifiedVersion: number | null;
  readonly embeddingIndexVersion: string;
}

export interface MemoryHeadSummaryDto {
  readonly currentVersion: number;
  readonly latestStatus: MemoryRevisionDto['status'];
  readonly revocationEpoch: number;
  readonly stale: boolean;
  readonly headCasVersion: number;
  readonly updatedAtIso: string;
}

export interface MemoryListEntryDto {
  readonly memory: MemoryRevisionDto;
  readonly head: MemoryHeadSummaryDto;
}

export interface MemoryConflictDto {
  readonly conflictId: string;
  readonly companyId: string;
  readonly scopeRef: string;
  readonly factKey: string;
  readonly memoryIdA: string;
  readonly memoryIdB: string;
  readonly status: 'OPEN' | 'RESOLVED';
  readonly winningMemoryId: string | null;
  readonly resolutionNote: string | null;
  readonly resolvedByPrincipalId: string | null;
  readonly resolvedAtIso: string | null;
  readonly createdAtIso: string;
}

export interface HybridRagHitDto {
  readonly rank: number;
  readonly denseRank: number | null;
  readonly lexicalRank: number | null;
  readonly denseDistance: number | null;
  readonly lexicalScore: number | null;
  readonly rrfScoreNum: string;
  readonly rrfScoreDen: string;
  readonly rrfScore: number;
  readonly memory: MemoryRevisionDto;
}

export interface QueryHybridRagResponseDto {
  readonly queryText: string;
  readonly indexVersion: string;
  readonly asKnownAtIso: string;
  readonly effectiveAtIso: string;
  readonly hits: readonly HybridRagHitDto[];
}

export interface RevokeMemoryResponseDto {
  readonly revocationId: string;
  readonly targetRef: string;
  readonly invalidatedMemoryIds: readonly string[];
  readonly quarantinedCapabilityIds: readonly string[];
  readonly impactedCount: number;
}

export interface CapabilityProfileMetricDto {
  readonly metricId: string;
  readonly capabilityVersionId: string;
  readonly evaluationId: string;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly passRateBps: number;
  readonly unknownRateBps: number;
  readonly p95LatencyMs: number;
  readonly avgCostMicroUsd: string;
  readonly createdAtIso: string;
}

export interface CapabilityVersionSummaryDto {
  readonly versionId: string;
  readonly version: number;
  readonly status: string;
  readonly producerPrincipalId: string;
  readonly contentHash: string;
  readonly worstCaseCostMicroUsd: string;
  readonly lastEvaluationId: string | null;
  readonly createdAtIso: string;
  readonly latestProfileMetric: CapabilityProfileMetricDto | null;
}

export interface CapabilityListEntryDto {
  readonly capability: {
    readonly capabilityId: string;
    readonly companyId: string;
    readonly slug: string;
    readonly kind: CapabilityKindDto;
    readonly ownerOrgId: string | null;
    readonly ownerPrincipalId: string;
    readonly description: string;
    readonly createdAtIso: string;
  };
  readonly head: {
    readonly capabilityId: string;
    readonly activeVersionId: string | null;
    readonly activeVersion: number | null;
    readonly enabled: boolean;
    readonly quarantined: boolean;
    readonly headCasVersion: number;
    readonly updatedAtIso: string;
  };
  readonly activeVersion: {
    readonly versionId: string;
    readonly version: number;
    readonly status: string;
    readonly worstCaseCostMicroUsd: string;
  } | null;
  readonly latestVersion: {
    readonly versionId: string;
    readonly version: number;
    readonly status: string;
    readonly worstCaseCostMicroUsd: string;
  } | null;
  readonly versions: readonly CapabilityVersionSummaryDto[];
  readonly latestProfileMetric: CapabilityProfileMetricDto | null;
}

export interface ChangeProposalDto {
  readonly proposalId: string;
  readonly companyId: string;
  readonly proposerPrincipalId: string;
  readonly implementerPrincipalId: string | null;
  readonly evaluatorPrincipalId: string | null;
  readonly title: string;
  readonly targetCapabilitySlug: string;
  readonly status: 'DRAFT' | 'REVIEW' | 'EXPERIMENT' | 'CANARY' | 'ACTIVE' | 'REJECTED' | 'QUARANTINED';
  readonly baselineHash: string;
  readonly candidateHash: string | null;
  readonly touchedPaths: readonly string[];
  readonly diffDigest: string | null;
  readonly rdClientRequestKey: string | null;
  readonly rdArtifactRef: string | null;
  readonly rdCostMicroUsd: string;
  readonly evalCostMicroUsd: string;
  readonly trafficCapBps: number;
  readonly costCapMicroUsd: string;
  readonly targetCapabilityVersionId: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ExperimentListEntryDto {
  readonly experimentId: string;
  readonly companyId: string;
  readonly name: string;
  readonly status: 'DRAFT' | 'FROZEN' | 'RUNNING' | 'COMPLETED' | 'ABORTED';
  readonly protocolHash: string;
  readonly datasetRef: string;
  readonly holdoutHash: string;
  readonly rubricHash: string;
  readonly maxAllowedRegressionBps: number;
  readonly amortizationRuns: number;
  readonly createdByPrincipalId: string;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly variantCount: number;
  readonly assignmentCount: number;
  readonly latestOutcomeCount: number;
}

export interface ExperimentVariantDetailDto {
  readonly variantId: string;
  readonly armCode: string;
  readonly role: 'BASELINE' | 'VARIANT';
  readonly namespaceKey: string;
  readonly capabilityId: string | null;
  readonly capabilityVersionId: string | null;
  readonly rdCostMicroUsd: string;
  readonly maintenanceCostMicroUsd: string;
  readonly assignmentCount: number;
  readonly latestOutcomeCount: number;
  readonly missingOutcomeCount: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly unknownCount: number;
}

export interface GetExperimentResponseDto {
  readonly experiment: Omit<
    ExperimentListEntryDto,
    'variantCount' | 'assignmentCount' | 'latestOutcomeCount'
  >;
  readonly variants: readonly ExperimentVariantDetailDto[];
  readonly totalAssignments: number;
  readonly totalLatestOutcomes: number;
}

export interface ExperimentArmEconomicsSummaryDto {
  readonly armCode: string;
  readonly role: 'BASELINE' | 'VARIANT';
  readonly sampleCount: number;
  readonly verifiedPassCount: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly passRateBps: string;
  readonly directInferenceMicroUsd: string;
  readonly embeddingMicroUsd: string;
  readonly toolSandboxMicroUsd: string;
  readonly retryFailureMicroUsd: string;
  readonly verificationMicroUsd: string;
  readonly amortizedRdMicroUsd: string;
  readonly amortizedMaintenanceMicroUsd: string;
  readonly totalFullCostMicroUsd: string;
  readonly unitVerifiedValueCostMicroUsd: string | null;
  readonly avgLatencyMs: number;
  readonly humanMinutes: number;
}

export interface ExperimentVariantComparisonDto {
  readonly armCode: string;
  readonly baselineArmCode: string;
  readonly netSavingsMicroUsd: string;
  readonly latencyDeltaMs: number;
  readonly passRateDeltaBps: string;
  readonly nonInferiorityPassed: boolean;
  readonly promoteEligible: boolean;
}

export interface ExperimentReportDto {
  readonly experiment: GetExperimentResponseDto['experiment'];
  readonly aborted: boolean;
  readonly assignmentCountPerArm: number;
  readonly totalAssignments: number;
  readonly baseline: ExperimentArmEconomicsSummaryDto;
  readonly arms: readonly ExperimentArmEconomicsSummaryDto[];
  readonly comparisons: readonly ExperimentVariantComparisonDto[];
  readonly maxAllowedRegressionBps: number;
  readonly armDetails: readonly {
    readonly armCode: string;
    readonly variantId: string;
    readonly namespaceKey: string;
    readonly totalHumanMinutes: number;
    readonly recordedOutcomesCount: number;
    readonly missingOutcomesCount: number;
  }[];
}

export async function fetchMemories(
  token: string,
  signal?: AbortSignal,
): Promise<readonly MemoryListEntryDto[]> {
  const data = await requestJson<{ readonly memories: readonly MemoryListEntryDto[] }>(
    '/api/memory',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.memories;
}

export async function fetchMemoryConflicts(
  token: string,
  signal?: AbortSignal,
): Promise<readonly MemoryConflictDto[]> {
  const data = await requestJson<{ readonly conflicts: readonly MemoryConflictDto[] }>(
    '/api/memory/conflicts',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.conflicts;
}

export async function proposeMemoryApi(
  token: string,
  input: {
    readonly orgId?: string | null;
    readonly scopeRef: string;
    readonly factKey?: string | null;
    readonly purpose: string;
    readonly rightsRef: string;
    readonly kind: MemoryKindDto;
    readonly epistemicType: EpistemicTypeDto;
    readonly title: string;
    readonly contentText: string;
    readonly sourceRef: string;
  },
): Promise<void> {
  await requestJson('/api/memory/propose', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function verifyMemoryApi(
  token: string,
  memoryId: string,
  verdict: 'PASS' | 'FAIL' | 'UNKNOWN',
  notes?: string,
): Promise<void> {
  await requestJson(`/api/memory/${encodeURIComponent(memoryId)}/verify`, token, {
    method: 'POST',
    body: JSON.stringify({
      verdict,
      ...(notes !== undefined && notes.trim().length > 0 ? { notes: notes.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function promoteMemoryApi(token: string, memoryId: string): Promise<void> {
  await requestJson(`/api/memory/${encodeURIComponent(memoryId)}/promote`, token, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey() }),
  });
}

export async function resolveMemoryConflictApi(
  token: string,
  conflictId: string,
  winningMemoryId: string,
  supersedeLosing = true,
  resolutionNote?: string,
): Promise<void> {
  await requestJson(`/api/memory/conflicts/${encodeURIComponent(conflictId)}/resolve`, token, {
    method: 'POST',
    body: JSON.stringify({
      winningMemoryId,
      supersedeLosing,
      losingStatus: 'ARCHIVED',
      ...(resolutionNote !== undefined && resolutionNote.trim().length > 0
        ? { resolutionNote: resolutionNote.trim() }
        : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function queryHybridRagApi(
  token: string,
  input: {
    readonly queryText: string;
    readonly scopeRef?: string;
    readonly purpose?: string;
    readonly limit?: number;
  },
  signal?: AbortSignal,
): Promise<QueryHybridRagResponseDto> {
  return await requestJson<QueryHybridRagResponseDto>('/api/memory/rag', token, {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function revokeMemoryOrSourceApi(
  token: string,
  input: {
    readonly memoryId?: string;
    readonly sourceRef?: string;
    readonly reason: string;
  },
): Promise<RevokeMemoryResponseDto> {
  return await requestJson<RevokeMemoryResponseDto>('/api/memory/revoke', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchCapabilities(
  token: string,
  signal?: AbortSignal,
): Promise<readonly CapabilityListEntryDto[]> {
  const data = await requestJson<{ readonly capabilities: readonly CapabilityListEntryDto[] }>(
    '/api/capabilities',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.capabilities;
}

export async function publishCapabilityApi(
  token: string,
  capabilityId: string,
  capabilityVersionId: string,
  targetStatus: 'CANARY' | 'ACTIVE',
  reason?: string,
): Promise<void> {
  await requestJson(`/api/capabilities/${encodeURIComponent(capabilityId)}/publish`, token, {
    method: 'POST',
    body: JSON.stringify({
      capabilityVersionId,
      targetStatus,
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function quarantineCapabilityApi(
  token: string,
  capabilityId: string,
  action: 'QUARANTINE' | 'REVOKE',
  reason: string,
  versionId?: string,
): Promise<void> {
  await requestJson(`/api/capabilities/${encodeURIComponent(capabilityId)}/quarantine`, token, {
    method: 'POST',
    body: JSON.stringify({
      action,
      reason,
      ...(versionId !== undefined ? { versionId } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchChangeProposals(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ChangeProposalDto[]> {
  const data = await requestJson<{ readonly proposals: readonly ChangeProposalDto[] }>(
    '/api/evolution/proposals',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.proposals;
}

export async function proposeChangeApi(
  token: string,
  input: {
    readonly title: string;
    readonly targetCapabilitySlug: string;
    readonly baselineHash: string;
    readonly touchedPaths: readonly string[];
    readonly diffText?: string;
    readonly trafficCapBps?: number;
    readonly costCapMicroUsd: string;
  },
): Promise<void> {
  await requestJson('/api/evolution/proposals', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function decideChangeProposalApi(
  token: string,
  proposalId: string,
  input: {
    readonly decision: ChangeDecisionDtoType;
    readonly currentBaselineHash?: string;
    readonly toolName?: string;
    readonly revokeAction?: 'QUARANTINE' | 'REVOKE';
    readonly reason: string;
  },
): Promise<void> {
  await requestJson(`/api/evolution/proposals/${encodeURIComponent(proposalId)}/decide`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchExperiments(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ExperimentListEntryDto[]> {
  const data = await requestJson<{ readonly experiments: readonly ExperimentListEntryDto[] }>(
    '/api/experiments',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.experiments;
}

export async function getExperimentApi(
  token: string,
  experimentId: string,
  signal?: AbortSignal,
): Promise<GetExperimentResponseDto> {
  return await requestJson<GetExperimentResponseDto>(
    `/api/experiments/${encodeURIComponent(experimentId)}`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

export async function fetchExperimentReport(
  token: string,
  experimentId: string,
  signal?: AbortSignal,
): Promise<ExperimentReportDto> {
  return await requestJson<ExperimentReportDto>(
    `/api/experiments/${encodeURIComponent(experimentId)}/report`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

// --- Phase 4 M4 DTOs & API Helpers ---

export const PROJECT_STATUSES_LIST = [
  'PROPOSED',
  'ACTIVE',
  'BLOCKED',
  'CLOSED',
  'CANCELLED',
] as const;
export type ProjectStatusDto = (typeof PROJECT_STATUSES_LIST)[number];

export const PRODUCT_STATUSES_LIST = [
  'DEVELOPMENT',
  'OPERATING',
  'SALES_PAUSED',
  'RETIRING',
  'RETIRED',
] as const;
export type ProductStatusDto = (typeof PRODUCT_STATUSES_LIST)[number];

export const COMMITMENT_STATUSES_LIST = [
  'OPEN',
  'PARTIAL',
  'FULFILLED',
  'DISPUTED',
  'CANCELLED',
  'TRANSFERRED',
] as const;
export type CommitmentStatusDto = (typeof COMMITMENT_STATUSES_LIST)[number];

export const FULFILLMENT_VERDICTS_LIST = ['ACCEPTED', 'REJECTED', 'DISPUTED'] as const;
export type FulfillmentVerdictDto = (typeof FULFILLMENT_VERDICTS_LIST)[number];

export const SUPPORT_CASE_STATUSES_LIST = [
  'OPEN',
  'INVESTIGATING',
  'RESOLVED',
  'CLOSED',
] as const;
export type SupportCaseStatusDto = (typeof SUPPORT_CASE_STATUSES_LIST)[number];

export const COMMERCIAL_FACT_KINDS_LIST = [
  'ESTIMATED',
  'ORDER',
  'REVENUE',
  'CASH_IN',
  'CASH_OUT',
  'COST',
  'REFUND',
  'RECEIVABLE',
  'PAYABLE',
  'CORRECTION',
] as const;
export type CommercialFactKindDto = (typeof COMMERCIAL_FACT_KINDS_LIST)[number];

export const NON_CORRECTION_FACT_KINDS_LIST = [
  'ESTIMATED',
  'ORDER',
  'REVENUE',
  'CASH_IN',
  'CASH_OUT',
  'COST',
  'REFUND',
  'RECEIVABLE',
  'PAYABLE',
] as const;
export type NonCorrectionFactKindDto = (typeof NON_CORRECTION_FACT_KINDS_LIST)[number];

export const RECONCILIATION_STATUSES_LIST = ['MATCHED', 'DISPUTED', 'UNMATCHED'] as const;
export type ReconciliationStatusDto = (typeof RECONCILIATION_STATUSES_LIST)[number];

export const ATTENTION_PRIORITIES_LIST = ['P0', 'P1', 'P2', 'P3'] as const;
export type AttentionPriorityDto = (typeof ATTENTION_PRIORITIES_LIST)[number];

export const DR_RECONCILIATION_FEEDS_LIST = [
  'revocations_deletions',
  'approval_idempotency',
  'actions',
  'usage',
  'request_resources',
  'responsibilities',
] as const;
export type DrReconciliationFeedDto = (typeof DR_RECONCILIATION_FEEDS_LIST)[number];

export interface ProjectDto {
  readonly projectId: string;
  readonly companyId: string;
  readonly ownerPrincipalId: string;
  readonly name: string;
  readonly goalRef: string;
  readonly acceptanceRef: string;
  readonly state: ProjectStatusDto;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ProductVersionDto {
  readonly companyId: string;
  readonly productId: string;
  readonly version: number;
  readonly artifactVersionId: string | null;
  readonly releaseDecisionRef: string;
  readonly verificationRef: string;
  readonly recordedAtIso: string;
}

export interface ProductListEntryDto {
  readonly productId: string;
  readonly companyId: string;
  readonly ownerPrincipalId: string;
  readonly name: string;
  readonly maintenanceRef: string;
  readonly state: ProductStatusDto;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly versions: readonly ProductVersionDto[];
  readonly latestVersion: ProductVersionDto | null;
}

export interface FulfillmentDto {
  readonly fulfillmentId: string;
  readonly companyId: string;
  readonly commitmentId: string;
  readonly producerPrincipalId: string;
  readonly artifactVersionId: string | null;
  readonly evidenceRef: string;
  readonly scopePartRef: string;
  readonly recordedAtIso: string;
}

export interface FulfillmentAcceptanceDto {
  readonly acceptanceId: string;
  readonly companyId: string;
  readonly commitmentId: string;
  readonly fulfillmentId: string;
  readonly producerPrincipalId: string;
  readonly reviewerPrincipalId: string;
  readonly verdict: FulfillmentVerdictDto;
  readonly evidenceRef: string;
  readonly recordedAtIso: string;
}

export interface CustomerCommitmentListEntryDto {
  readonly commitmentId: string;
  readonly companyId: string;
  readonly customerId: string;
  readonly orderId: string;
  readonly productId: string;
  readonly productVersion: number;
  readonly ownerPrincipalId: string;
  readonly scopeRef: string;
  readonly requiredScopeParts: readonly string[];
  readonly acceptanceRef: string;
  readonly authorizationRef: string;
  readonly deadlineIso: string | null;
  readonly state: CommitmentStatusDto;
  readonly successorCommitmentId: string | null;
  readonly transferEvidenceRef: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly fulfillments: readonly FulfillmentDto[];
  readonly acceptances: readonly FulfillmentAcceptanceDto[];
}

export interface SupportCaseDto {
  readonly caseId: string;
  readonly companyId: string;
  readonly customerId: string;
  readonly commitmentId: string;
  readonly ownerPrincipalId: string;
  readonly summary: string;
  readonly state: SupportCaseStatusDto;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CurrencyRevenueFiveStageSummaryDto {
  readonly currency: string;
  readonly currencyExponent: number;
  readonly estimatedMinor: string;
  readonly contractedMinor: string;
  readonly settledMinor: string;
  readonly receivedMinor: string;
  readonly availableCashMinor: string;
  readonly cashOutMinor: string;
  readonly refundMinor: string;
  readonly costMinor: string;
  readonly receivableMinor: string;
  readonly payableMinor: string;
  readonly netContributionMinor: string;
  readonly factCount: number;
}

export interface RevenueFiveStateSummaryDto {
  readonly currencies: readonly CurrencyRevenueFiveStageSummaryDto[];
  readonly totalFactCount: number;
  readonly estimatedFactCount: number;
  readonly authoritativeFactCount: number;
  readonly correctionFactCount: number;
  readonly reconciliationCounts: {
    readonly matched: number;
    readonly disputed: number;
    readonly unmatched: number;
    readonly unreconciled: number;
  };
}

export interface CommercialReconciliationDto {
  readonly reconciliationId: string;
  readonly companyId: string;
  readonly factId: string;
  readonly recordedByPrincipalId: string;
  readonly reviewerPrincipalId: string;
  readonly version: number;
  readonly status: ReconciliationStatusDto;
  readonly evidenceRef: string;
  readonly recordedAtIso: string;
}

export interface CommercialFactListEntryDto {
  readonly factId: string;
  readonly companyId: string;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly payloadHash: string;
  readonly kind: CommercialFactKindDto;
  readonly amountMinor: string;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly orderId: string | null;
  readonly correctsId: string | null;
  readonly targetKind: NonCorrectionFactKindDto | null;
  readonly evidenceRef: string;
  readonly recordedByPrincipalId: string;
  readonly occurredAtIso: string;
  readonly recordedAtIso: string;
  readonly latestReconciliation: CommercialReconciliationDto | null;
  readonly reconciliationStatus: ReconciliationStatusDto | null;
}

export interface CurrencyPnlDisclosureDto {
  readonly currency: string;
  readonly currencyExponent: number;
  readonly estimatedProjectedMinor: string;
  readonly contractedMinor: string;
  readonly verifiedSettledRevenueMinor: string;
  readonly refundMinor: string;
  readonly receivedCashInMinor: string;
  readonly cashOutMinor: string;
  readonly availableCashMinor: string;
  readonly directCommercialCostMinor: string;
  readonly unsettledReceivableMinor: string;
  readonly unsettledPayableMinor: string;
  readonly netContributionMinor: string;
}

export interface PerformanceAttributionViewDto {
  readonly companyId: string;
  readonly readOnly: true;
  readonly canMutateAuthority: false;
  readonly revenueSummary: RevenueFiveStateSummaryDto;
  readonly pnlByCurrency: readonly CurrencyPnlDisclosureDto[];
  readonly usageEntryCost: {
    readonly currency: 'USD';
    readonly currencyExponent: 6;
    readonly confirmedCostMicroUsd: string;
    readonly entryCount: number;
    readonly correctionEntryCount: number;
    readonly separatelyDisclosedNoDoubleCount: true;
  };
  readonly sharedCostMinor: string;
  readonly costAllocation: {
    readonly amountMinor: string;
    readonly totalWeight: string;
    readonly allocations: readonly {
      readonly consumerId: string;
      readonly weight: string;
      readonly allocatedMinor: string;
    }[];
    readonly suspenseMinor: string;
  };
  readonly frozenCohort: {
    readonly totalExpected: number;
    readonly acceptedCount: number;
    readonly failedCount: number;
    readonly cancelledCount: number;
    readonly pendingCount: number;
    readonly unknownCount: number;
    readonly notStartedCount: number;
    readonly acceptanceRateBps: string;
    readonly totalCostIds: number;
    readonly resolvedCostCount: number;
    readonly unresolvedCostCount: number;
    readonly netCostMinor: string;
    readonly costPerAcceptedMinor: string | null;
    readonly provisional: boolean;
  };
  readonly slotUtilization: {
    readonly windowStartMs: number;
    readonly windowEndMs: number;
    readonly windowDurationMs: string;
    readonly occupiedSlotMs: string;
    readonly unknownSlotMs: string;
    readonly capacitySlotMs: string;
    readonly utilizationBps: string | null;
    readonly overCapacity: boolean;
  };
  readonly humanMinutes: {
    readonly loggedHumanMinutes: number;
    readonly experimentOutcomeHumanMinutes: number;
    readonly attentionEstimatedHumanMinutes: number;
    readonly callerSuppliedHumanMinutes: number;
    readonly totalHumanMinutes: number;
  };
}

export interface InitiativePolicyRevisionDto {
  readonly companyId: string;
  readonly missionId: string;
  readonly revision: number;
  readonly ownerPrincipalId: string;
  readonly goalRef: string;
  readonly triggerRef: string;
  readonly budgetRef: string;
  readonly approvalRef: string;
  readonly contentHash: string;
  readonly validFromIso: string;
  readonly validUntilIso: string;
  readonly anchorAtIso: string;
  readonly intervalSeconds: number;
  readonly graceSeconds: number;
  readonly misfirePolicy: 'LATEST' | 'SKIP';
  readonly maxPerWindow: number;
  readonly windowSeconds: number;
  readonly cooldownSeconds: number;
  readonly maxDepth: number;
  readonly recordedAtIso: string;
}

export interface InitiativeHeadDto {
  readonly companyId: string;
  readonly missionId: string;
  readonly revision: number;
  readonly enabled: boolean;
  readonly scanWatermarkIso: string;
  readonly version: number;
  readonly updatedAtIso: string;
}

export interface InitiativeOccurrenceDto {
  readonly companyId: string;
  readonly missionId: string;
  readonly occurrenceKey: string;
  readonly revision: number;
  readonly payloadHash: string;
  readonly sourceKind: 'TIME' | 'EVENT';
  readonly slotAtIso: string | null;
  readonly eventId: string | null;
  readonly evidenceRef: string | null;
  readonly skippedCount: number;
  readonly outcome:
    | 'PROPOSAL_CANDIDATE_ONLY'
    | 'SUPPRESSED_LINEAGE'
    | 'SUPPRESSED_POLICY'
    | 'SUPPRESSED_RATE'
    | 'SKIPPED';
  readonly recordedAtIso: string;
}

export interface InitiativeTaskBindingDto {
  readonly companyId: string;
  readonly missionId: string;
  readonly occurrenceKey: string;
  readonly outcome: 'PROPOSAL_CANDIDATE_ONLY';
  readonly taskId: string;
  readonly createdTask: boolean;
  readonly approvalRef: string;
  readonly createdAtIso: string;
}

export interface InitiativeMissionListEntryDto {
  readonly head: InitiativeHeadDto;
  readonly activePolicy: InitiativePolicyRevisionDto | null;
  readonly revisions: readonly InitiativePolicyRevisionDto[];
  readonly recentOccurrences: readonly InitiativeOccurrenceDto[];
  readonly taskBindings: readonly InitiativeTaskBindingDto[];
}

export interface ScanProactiveUtcSlotResultDto {
  readonly duplicate: boolean;
  readonly historicalReceiptOnly: boolean;
  readonly outcome:
    | 'PROPOSAL_CANDIDATE_ONLY'
    | 'SUPPRESSED_LINEAGE'
    | 'SUPPRESSED_POLICY'
    | 'SUPPRESSED_RATE'
    | 'SKIPPED'
    | 'NO_DUE_SLOT';
  readonly selectedSlotIso: string | null;
  readonly skippedCount: number;
  readonly suppressionReason: string | null;
  readonly occurrence: InitiativeOccurrenceDto | null;
  readonly head: InitiativeHeadDto;
}

export interface AttentionItemDto {
  readonly itemId: string;
  readonly companyId: string;
  readonly recipientPrincipalId: string;
  readonly sourceOrgId: string | null;
  readonly category: string;
  readonly priority: AttentionPriorityDto;
  readonly status: 'OPEN' | 'READ' | 'ACKNOWLEDGED' | 'DISMISSED';
  readonly decisionRef: string | null;
  readonly paramsHash: string;
  readonly dedupKey: string;
  readonly title: string;
  readonly evidence: Record<string, unknown>;
  readonly options: readonly unknown[];
  readonly recommendation: string;
  readonly ignoredConsequence: string;
  readonly humanMinutesEstimate: number;
  readonly defaultAuthorizedBehavior: string;
  readonly deadlineIso: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface AttentionDisplayGroupDto {
  readonly companyId: string;
  readonly recipientPrincipalId: string;
  readonly category: string;
  readonly highestPriority: AttentionPriorityDto;
  readonly hasCriticalP0: boolean;
  readonly itemCount: number;
  readonly distinctApprovalCount: number;
  readonly items: readonly {
    readonly id: string;
    readonly companyId: string;
    readonly recipientPrincipalId: string;
    readonly category: string;
    readonly priority: AttentionPriorityDto;
    readonly status: 'OPEN' | 'READ' | 'ACKNOWLEDGED' | 'DISMISSED';
    readonly title: string;
    readonly decisionRef: string | null;
    readonly paramsHash: string;
    readonly deadlineIso: string | null;
    readonly createdAtIso: string;
  }[];
}

export interface AttentionPreferenceDto {
  readonly companyId: string;
  readonly principalId: string;
  readonly silencedPriorities: readonly ('P1' | 'P2' | 'P3')[];
  readonly digestBatchWindowSeconds: number;
  readonly version: number;
  readonly updatedAtIso: string | null;
}

export interface StopProjectionDetailDto {
  readonly state: 'UNKNOWN_OR_PENDING' | 'FENCED_RECONCILING' | 'STOPPED_VERIFIED';
  readonly stopped: boolean;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly activeLeaseCount: number;
  readonly inFlightActionCount: number;
  readonly unknownActionCount: number;
}

export interface AttentionInboxDto {
  readonly companyId: string;
  readonly recipientPrincipalId: string;
  readonly preference: AttentionPreferenceDto;
  readonly items: readonly AttentionItemDto[];
  readonly displayGroups: readonly AttentionDisplayGroupDto[];
  readonly silencedCount: number;
  readonly totalMatchingCount: number;
  readonly stopProjectionState: StopProjectionDetailDto['state'];
  readonly stopProjection: StopProjectionDetailDto;
}

export interface ReplayTraceCallDto {
  readonly tick: number;
  readonly key: string;
  readonly operation: string;
  readonly target: string;
  readonly requestHash: string;
  readonly outcome: 'OBSERVED' | 'UNKNOWN' | 'REJECTED';
  readonly resultHash?: string;
}

export interface OfflineReplayDebugResultDto {
  readonly companyId: string;
  readonly mode: 'INSPECT' | 'OFFLINE_REPLAY';
  readonly valid: boolean;
  readonly diverged: boolean;
  readonly divergenceIndex: number | null;
  readonly divergenceReason: string | null;
  readonly allowed: boolean;
  readonly breakpointBlocked: boolean;
  readonly blockingReasons: readonly string[];
  readonly zeroProductionWritesVerified: true;
  readonly commercialPromotionAllowed: false;
  readonly envelopeConservationOk: boolean;
  readonly commercialFactDigestsOk: boolean;
  readonly checkedEnvelopeCount: number;
  readonly checkedCommercialFactCount: number;
  readonly checkedReceiptCount: number;
  readonly verifiedCount: number;
  readonly observedCalls: readonly ReplayTraceCallDto[];
  readonly fromIso: string | null;
  readonly eventCutoffIso: string | null;
  readonly revokedOrUnauthorizedRefs: readonly string[];
}

export interface DrFeedCutDto {
  readonly feed: DrReconciliationFeedDto;
  readonly rowCount: number;
  readonly sha256: string;
  readonly latestTimestampIso: string | null;
  readonly details: Record<string, unknown>;
}

export interface BackupSnapshotDto {
  readonly snapshotId: string;
  readonly companyId: string;
  readonly stopEpochAtBackup: number;
  readonly recoveryEpochAtBackup: number;
  readonly manifestStorageRef: string;
  readonly manifestSha256: string;
  readonly artifactCount: number;
  readonly feedCuts: Readonly<Record<DrReconciliationFeedDto, DrFeedCutDto>>;
  readonly createdByPrincipalId: string;
  readonly createdAtIso: string;
}

export interface DrFeedReconciliationDetailDto {
  readonly reconciled: boolean;
  readonly unresolvedCount?: number;
  readonly note?: string;
  readonly backupSha256: string | null;
  readonly liveSha256: string;
  readonly backupRowCount: number;
  readonly liveRowCount: number;
}

export interface RecoveryDrillDto {
  readonly drillId: string;
  readonly companyId: string;
  readonly backupSnapshotId: string;
  readonly priorRecoveryEpoch: number;
  readonly externalAnchorEpoch: number;
  readonly newRecoveryEpoch: number;
  readonly stopEpochAfterDrill: number;
  readonly rpoMs: number;
  readonly rtoMs: number;
  readonly guards: {
    readonly oldSiteFenced: boolean;
    readonly externalAnchorCurrent: boolean;
    readonly objectsVerified: boolean;
    readonly currentPolicyVerified: boolean;
    readonly occupancyReconciled: boolean;
    readonly unknownIsolated: boolean;
    readonly approved: boolean;
  };
  readonly feedReconciliation: Readonly<
    Record<DrReconciliationFeedDto, DrFeedReconciliationDetailDto>
  >;
  readonly verdict: 'REARM_CANDIDATE' | 'KEEP_STOPPED';
  readonly blockingReasons: readonly string[];
  readonly revokedLeaseCount: number;
  readonly revokedAgentTokenCount: number;
  readonly verifiedArtifactCount: number;
  readonly objectVerificationErrors: readonly string[];
  readonly missingRevocationTombstoneIds: readonly string[];
  readonly unresolvedUnknownDispatchCount: number;
  readonly unresolvedUnknownTicketCount: number;
  readonly reconciliationInventoryRef: string;
  readonly approvalRef: string | null;
  readonly executedByPrincipalId: string;
  readonly createdAtIso: string;
}

export interface ArtifactGcPlanCandidateDto {
  readonly artifactVersionId: string;
  readonly taskId: string;
  readonly logicalId: string;
  readonly version: number;
  readonly storageRef: string;
  readonly contentHash: string;
  readonly decision: 'DELETE_CANDIDATE' | 'BLOCKED';
  readonly refCount: number;
  readonly refCountScanned: number;
  readonly held: boolean;
  readonly backupDependency: boolean;
  readonly generationMatch: boolean;
  readonly policyAllowed: boolean;
  readonly deleteIdentityFenced: boolean;
  readonly blockingReasons: readonly string[];
  readonly referenceSources: readonly string[];
}

export interface ArtifactGcPlanResultDto {
  readonly companyId: string;
  readonly readOnly: true;
  readonly totalScannedArtifacts: number;
  readonly deleteCandidateCount: number;
  readonly blockedCount: number;
  readonly refCountScanned: number;
  readonly candidates: readonly ArtifactGcPlanCandidateDto[];
}

// --- M4 Fetch & Mutation Functions ---

export async function fetchProjects(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ProjectDto[]> {
  const data = await requestJson<{ readonly projects: readonly ProjectDto[] }>(
    '/api/business/projects',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.projects;
}

export async function createProjectApi(
  token: string,
  input: {
    readonly name: string;
    readonly goalRef: string;
    readonly acceptanceRef: string;
  },
): Promise<void> {
  await requestJson('/api/business/projects', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function transitionProjectApi(
  token: string,
  projectId: string,
  targetState: ProjectStatusDto,
  expectedVersion: number,
): Promise<void> {
  await requestJson(`/api/business/projects/${encodeURIComponent(projectId)}/transition`, token, {
    method: 'POST',
    body: JSON.stringify({
      targetState,
      expectedVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchProducts(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ProductListEntryDto[]> {
  const data = await requestJson<{ readonly products: readonly ProductListEntryDto[] }>(
    '/api/business/products',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.products;
}

export async function createProductApi(
  token: string,
  input: {
    readonly name: string;
    readonly maintenanceRef: string;
  },
): Promise<void> {
  await requestJson('/api/business/products', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function publishProductVersionApi(
  token: string,
  productId: string,
  input: {
    readonly artifactVersionId?: string | null;
    readonly releaseDecisionRef: string;
    readonly verificationRef: string;
  },
): Promise<void> {
  await requestJson(`/api/business/products/${encodeURIComponent(productId)}/versions`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function transitionProductApi(
  token: string,
  productId: string,
  targetState: ProductStatusDto,
  expectedVersion: number,
): Promise<void> {
  await requestJson(`/api/business/products/${encodeURIComponent(productId)}/transition`, token, {
    method: 'POST',
    body: JSON.stringify({
      targetState,
      expectedVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function registerCustomerRefApi(
  token: string,
  input: {
    readonly provider: string;
    readonly providerAccount: string;
    readonly externalKey: string;
    readonly displayName: string;
    readonly rightsRef: string;
  },
): Promise<{ readonly customerId: string }> {
  return await requestJson<{ readonly customerId: string }>('/api/business/customers', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function observeOrderRefApi(
  token: string,
  input: {
    readonly customerId: string;
    readonly provider: string;
    readonly providerAccount: string;
    readonly externalKey: string;
    readonly currency: string;
    readonly currencyExponent?: number;
  },
): Promise<{ readonly orderId: string }> {
  return await requestJson<{ readonly orderId: string }>('/api/business/orders', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchCommitments(
  token: string,
  signal?: AbortSignal,
): Promise<readonly CustomerCommitmentListEntryDto[]> {
  const data = await requestJson<{
    readonly commitments: readonly CustomerCommitmentListEntryDto[];
  }>('/api/business/commitments', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
  return data.commitments;
}

export async function authorizeCommitmentApi(
  token: string,
  input: {
    readonly customerId: string;
    readonly orderId: string;
    readonly productId: string;
    readonly productVersion: number;
    readonly scopeRef: string;
    readonly requiredScopeParts?: readonly string[];
    readonly acceptanceRef: string;
    readonly authorizationRef: string;
    readonly deadlineIso?: string | null;
  },
): Promise<void> {
  await requestJson('/api/business/commitments', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function transitionCommitmentApi(
  token: string,
  commitmentId: string,
  input: {
    readonly targetState: CommitmentStatusDto;
    readonly expectedVersion: number;
    readonly successorCommitmentId?: string | null;
    readonly transferEvidenceRef?: string | null;
  },
): Promise<void> {
  await requestJson(
    `/api/business/commitments/${encodeURIComponent(commitmentId)}/transition`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function recordFulfillmentApi(
  token: string,
  commitmentId: string,
  input: {
    readonly evidenceRef: string;
    readonly scopePartRef: string;
    readonly artifactVersionId?: string | null;
  },
): Promise<void> {
  await requestJson(
    `/api/business/commitments/${encodeURIComponent(commitmentId)}/fulfillments`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function acceptFulfillmentApi(
  token: string,
  fulfillmentId: string,
  input: {
    readonly commitmentId?: string;
    readonly verdict: FulfillmentVerdictDto;
    readonly evidenceRef: string;
  },
): Promise<void> {
  await requestJson(
    `/api/business/fulfillments/${encodeURIComponent(fulfillmentId)}/accept`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function fetchSupportCases(
  token: string,
  signal?: AbortSignal,
): Promise<readonly SupportCaseDto[]> {
  const data = await requestJson<{ readonly supportCases: readonly SupportCaseDto[] }>(
    '/api/business/support-cases',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.supportCases;
}

export async function openSupportCaseApi(
  token: string,
  input: {
    readonly customerId: string;
    readonly commitmentId: string;
    readonly summary: string;
  },
): Promise<void> {
  await requestJson('/api/business/support-cases', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function transitionSupportCaseApi(
  token: string,
  caseId: string,
  targetState: SupportCaseStatusDto,
  expectedVersion: number,
): Promise<void> {
  await requestJson(`/api/business/support-cases/${encodeURIComponent(caseId)}/transition`, token, {
    method: 'POST',
    body: JSON.stringify({
      targetState,
      expectedVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchRevenueSummary(
  token: string,
  signal?: AbortSignal,
): Promise<RevenueFiveStateSummaryDto> {
  return await requestJson<RevenueFiveStateSummaryDto>('/api/revenue/summary', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchCommercialFacts(
  token: string,
  signal?: AbortSignal,
): Promise<readonly CommercialFactListEntryDto[]> {
  const data = await requestJson<{ readonly facts: readonly CommercialFactListEntryDto[] }>(
    '/api/revenue/facts',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.facts;
}

export async function proposeEstimatedRevenueApi(
  token: string,
  input: {
    readonly provider: string;
    readonly providerAccount: string;
    readonly eventKey: string;
    readonly amountMinor: string;
    readonly currency: string;
    readonly currencyExponent: number;
    readonly orderId?: string | null;
    readonly evidenceRef: string;
  },
): Promise<void> {
  await requestJson('/api/revenue/estimates', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function recordCommercialFactApi(
  token: string,
  input: {
    readonly provider: string;
    readonly providerAccount: string;
    readonly eventKey: string;
    readonly kind: CommercialFactKindDto;
    readonly amountMinor: string;
    readonly currency: string;
    readonly currencyExponent: number;
    readonly orderId?: string | null;
    readonly correctsId?: string | null;
    readonly targetKind?: NonCorrectionFactKindDto | null;
    readonly evidenceRef: string;
  },
): Promise<void> {
  await requestJson('/api/revenue/facts', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function reconcileCommercialFactApi(
  token: string,
  factId: string,
  status: ReconciliationStatusDto,
  evidenceRef: string,
): Promise<void> {
  await requestJson(`/api/revenue/facts/${encodeURIComponent(factId)}/reconcile`, token, {
    method: 'POST',
    body: JSON.stringify({
      status,
      evidenceRef,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function evaluatePerformanceAttributionApi(
  token: string,
  input: {
    readonly currency?: string;
    readonly filterToCurrency?: boolean;
    readonly costToAllocateMinor?: string;
    readonly sharedCostMinor?: string;
    readonly allocationWeights?: readonly {
      readonly consumerId: string;
      readonly weight: string;
    }[];
    readonly humanMinutes?: number;
  },
  signal?: AbortSignal,
): Promise<PerformanceAttributionViewDto> {
  return await requestJson<PerformanceAttributionViewDto>('/api/revenue/attribution', token, {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchProactiveMissions(
  token: string,
  signal?: AbortSignal,
): Promise<readonly InitiativeMissionListEntryDto[]> {
  const data = await requestJson<{ readonly missions: readonly InitiativeMissionListEntryDto[] }>(
    '/api/proactive/missions',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.missions;
}

export async function publishInitiativePolicyApi(
  token: string,
  input: {
    readonly missionId?: string;
    readonly goalRef: string;
    readonly triggerRef: string;
    readonly budgetRef: string;
    readonly approvalRef: string;
    readonly validFromIso: string;
    readonly validUntilIso: string;
    readonly anchorAtIso: string;
    readonly intervalSeconds: number;
    readonly graceSeconds: number;
    readonly misfirePolicy: 'LATEST' | 'SKIP';
    readonly maxPerWindow: number;
    readonly windowSeconds: number;
    readonly cooldownSeconds: number;
    readonly maxDepth: number;
    readonly activateRevision?: boolean;
  },
): Promise<void> {
  await requestJson('/api/proactive/policies', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function toggleInitiativeHeadApi(
  token: string,
  missionId: string,
  input: {
    readonly expectedVersion: number;
    readonly enabled: boolean;
    readonly watermarkIso?: string;
  },
): Promise<void> {
  await requestJson(`/api/proactive/missions/${encodeURIComponent(missionId)}/toggle`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function scanProactiveUtcSlotApi(
  token: string,
  missionId: string,
  input: {
    readonly nowIso?: string;
    readonly sourceDepth?: number;
    readonly budgetAvailable?: boolean;
  },
): Promise<ScanProactiveUtcSlotResultDto> {
  return await requestJson<ScanProactiveUtcSlotResultDto>(
    `/api/proactive/missions/${encodeURIComponent(missionId)}/scan`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function bindInitiativeTaskApi(
  token: string,
  missionId: string,
  input: {
    readonly occurrenceKey: string;
    readonly approvalRef: string;
    readonly title?: string;
  },
): Promise<void> {
  await requestJson(`/api/proactive/missions/${encodeURIComponent(missionId)}/bind-task`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchAttentionInbox(
  token: string,
  includeSilenced = false,
  signal?: AbortSignal,
): Promise<AttentionInboxDto> {
  const params = new URLSearchParams();
  if (includeSilenced) {
    params.set('includeSilenced', '1');
  }
  const suffix = params.toString();
  return await requestJson<AttentionInboxDto>(
    `/api/attention/inbox${suffix.length > 0 ? `?${suffix}` : ''}`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
}

export async function enqueueAttentionItemApi(
  token: string,
  input: {
    readonly recipientPrincipalId: string;
    readonly category: string;
    readonly priority: AttentionPriorityDto;
    readonly decisionRef?: string;
    readonly paramsHash?: string;
    readonly dedupKey: string;
    readonly title: string;
    readonly deadlineIso?: string;
  },
): Promise<void> {
  await requestJson('/api/attention/items', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function updateAttentionSilencePolicyApi(
  token: string,
  input: {
    readonly silencedPriorities: readonly string[];
    readonly digestBatchWindowSeconds?: number;
    readonly expectedVersion?: number;
  },
): Promise<void> {
  await requestJson('/api/attention/preferences', token, {
    method: 'PUT',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function markAttentionItemStateApi(
  token: string,
  itemId: string,
  targetState: 'READ' | 'ACKNOWLEDGED' | 'DISMISSED',
  expectedVersion: number,
): Promise<void> {
  await requestJson(`/api/attention/items/${encodeURIComponent(itemId)}/state`, token, {
    method: 'POST',
    body: JSON.stringify({
      targetState,
      expectedVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function runOfflineReplayDebugApi(
  token: string,
  input: {
    readonly mode: 'INSPECT' | 'OFFLINE_REPLAY';
    readonly fromIso?: string;
    readonly eventCutoffIso?: string;
    readonly limit?: number;
    readonly breakpoint?: {
      readonly point: 'BEFORE_ADMISSION' | 'AFTER_CHECKPOINT';
      readonly checkpointVerified?: boolean;
    };
    readonly expectedFixtureCalls?: readonly ReplayTraceCallDto[];
  },
  signal?: AbortSignal,
): Promise<OfflineReplayDebugResultDto> {
  return await requestJson<OfflineReplayDebugResultDto>('/api/replay/run', token, {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchBackupSnapshots(
  token: string,
  signal?: AbortSignal,
): Promise<readonly BackupSnapshotDto[]> {
  const data = await requestJson<{ readonly backups: readonly BackupSnapshotDto[] }>(
    '/api/dr/backups',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.backups;
}

export async function createBackupSnapshotApi(
  token: string,
  logicalIdPrefix?: string,
): Promise<void> {
  await requestJson('/api/dr/backups', token, {
    method: 'POST',
    body: JSON.stringify({
      ...(logicalIdPrefix !== undefined && logicalIdPrefix.trim().length > 0
        ? { logicalIdPrefix: logicalIdPrefix.trim() }
        : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchRecoveryDrills(
  token: string,
  signal?: AbortSignal,
): Promise<readonly RecoveryDrillDto[]> {
  const data = await requestJson<{ readonly drills: readonly RecoveryDrillDto[] }>(
    '/api/dr/drills',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.drills;
}

export async function executeDrDrillApi(
  token: string,
  input: {
    readonly backupSnapshotId: string;
    readonly externalAnchorEpoch: number;
    readonly reconciliationInventoryRef: string;
    readonly approvalRef?: string;
    readonly fenceOldSite?: boolean;
  },
): Promise<void> {
  await requestJson('/api/dr/drill', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function evaluateArtifactGcPlanApi(
  token: string,
  input: {
    readonly policyAllowed?: boolean;
    readonly deleteIdentityFenced?: boolean;
    readonly heldArtifactIds?: readonly string[];
    readonly limit?: number;
  },
  signal?: AbortSignal,
): Promise<ArtifactGcPlanResultDto> {
  return await requestJson<ArtifactGcPlanResultDto>('/api/dr/gc-plan', token, {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal !== undefined ? { signal } : {}),
  });
}

// ============================================================================
// Phase 5 M5 API Types & Helpers (Maturity/SLO, Tech Debt/Retirement, Continuity)
// ============================================================================

export const COGNITIVE_HEALTH_DIMENSIONS_LIST = [
  'knowledge_freshness',
  'context_anchor_completeness',
  'evidence_coverage',
  'prediction_calibration',
  'memory_conflict_rate',
  'capability_drift',
  'repetition_rate',
  'goal_deviation',
] as const;

export type CognitiveHealthDimensionDto = (typeof COGNITIVE_HEALTH_DIMENSIONS_LIST)[number];
export type OperationWindowStatusDto = 'DRAFT' | 'ACTIVE' | 'CLOSED' | 'ABORTED';
export type CognitiveHealthStatusDto = 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'UNKNOWN';
export type RetrospectiveVerdictDto = 'ACCEPTED' | 'REJECTED' | 'DEFERRED';

export interface CognitiveThresholdConfigDto {
  readonly healthyThresholdBps: number;
  readonly degradedThresholdBps: number;
}

export interface OperationWindowObjectivesDto {
  readonly minRequiredSamples: number;
  readonly sloTargetSuccessBps: number;
  readonly maxUnknownRateBps: number;
  readonly maxP95Ms: number;
  readonly maxRpoMs: number;
  readonly maxRtoMs: number;
  readonly cognitiveThresholds?: Readonly<
    Partial<Record<CognitiveHealthDimensionDto, CognitiveThresholdConfigDto>>
  >;
}

export interface OperationWindowDto {
  readonly windowId: string;
  readonly companyId: string;
  readonly name: string;
  readonly businessScope: string;
  readonly windowDays: number;
  readonly baselineRef: string;
  readonly metricPolicyVersion: string;
  readonly objectives: OperationWindowObjectivesDto;
  readonly ownerPrincipalId: string;
  readonly evaluatorPrincipalId: string;
  readonly status: OperationWindowStatusDto;
  readonly startedAtIso: string | null;
  readonly endsAtIso: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CognitiveHealthDimensionResultDto {
  readonly dimension: CognitiveHealthDimensionDto;
  readonly sampleCount: number;
  readonly scoreBps: number | null;
  readonly status: CognitiveHealthStatusDto;
  readonly healthyThresholdBps: number;
  readonly degradedThresholdBps: number;
}

export interface SloSnapshotDto {
  readonly snapshotId: string;
  readonly companyId: string;
  readonly windowId: string;
  readonly windowDays: number;
  readonly elapsedDays: number;
  readonly cutoffAtIso: string;
  readonly sampleCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly errorRateBps: string;
  readonly unknownRateBps: string;
  readonly errorBudgetRemainingBps: string;
  readonly burnRateBps: string;
  readonly unknownCount: number;
  readonly measuredRpoMs: string;
  readonly measuredRtoMs: string;
  readonly coldStartCostMicroUsd: string;
  readonly reuseCostMicroUsd: string;
  readonly totalCostMicroUsd: string;
  readonly humanMinutes: number;
  readonly cognitiveHealth: Readonly<
    Record<CognitiveHealthDimensionDto, CognitiveHealthDimensionResultDto>
  >;
  readonly unknownDimensions: readonly CognitiveHealthDimensionDto[];
  readonly unhealthyDimensions: readonly CognitiveHealthDimensionDto[];
  readonly degradedDimensions: readonly CognitiveHealthDimensionDto[];
  readonly sloPassed: boolean;
  readonly eligibleForMaturityPromotion: boolean;
  readonly blockingReasons: readonly string[];
  readonly snapshotDigest: string;
  readonly recordedByPrincipalId: string;
  readonly recordedAtIso: string;
}

export interface OperationalRetrospectiveDto {
  readonly retrospectiveId: string;
  readonly companyId: string;
  readonly windowId: string;
  readonly snapshotId: string;
  readonly ownerPrincipalId: string;
  readonly reviewerPrincipalId: string;
  readonly verdict: RetrospectiveVerdictDto;
  readonly findings: readonly string[];
  readonly proposalRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly notes: string;
  readonly readOnlyAttribution: true;
  readonly canMutateAuthority: false;
  readonly recordedAtIso: string;
}

export type TechDebtStatusDto =
  | 'OPEN'
  | 'TRIAGED'
  | 'MITIGATING'
  | 'RESOLVED'
  | 'ACCEPTED_RISK'
  | 'WONT_FIX';

export type AssetCriticalityDto = 'CRITICAL_GUARD' | 'STANDARD' | 'LOW';
export type AssetRetirementDecisionDto = 'BLOCKED' | 'DRAINING' | 'RETIRED' | 'RESTORED_PRIOR';

export interface TechDebtItemDto {
  readonly techDebtId: string;
  readonly companyId: string;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly criticality: AssetCriticalityDto;
  readonly ownerPrincipalId: string;
  readonly purpose: string;
  readonly maintenanceCommitment: string;
  readonly exitCriteria: string;
  readonly upkeepCostMicroUsd: string;
  readonly status: TechDebtStatusDto;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface AssetInventoryHealthDto {
  readonly companyId: string;
  readonly generatedAtIso: string;
  readonly capabilities: {
    readonly totalIdentities: number;
    readonly activeHeadCount: number;
    readonly quarantinedHeadCount: number;
    readonly activeVersionCount: number;
    readonly canaryVersionCount: number;
    readonly deprecatedVersionCount: number;
    readonly quarantinedVersionCount: number;
    readonly retiredVersionCount: number;
  };
  readonly products: {
    readonly totalCount: number;
    readonly activeCount: number;
    readonly retiredCount: number;
    readonly byState: Readonly<Record<string, number>>;
  };
  readonly memories: {
    readonly totalIdentities: number;
    readonly activeCount: number;
    readonly promotedCount: number;
    readonly revokedCount: number;
    readonly staleCount: number;
    readonly archivedCount: number;
  };
  readonly agents: {
    readonly totalCount: number;
    readonly activeCount: number;
    readonly suspendedCount: number;
    readonly quarantinedCount: number;
    readonly retiredCount: number;
  };
  readonly techDebt: {
    readonly totalCount: number;
    readonly openCount: number;
    readonly triagedCount: number;
    readonly mitigatingCount: number;
    readonly resolvedCount: number;
    readonly acceptedRiskCount: number;
    readonly wontFixCount: number;
    readonly activeCount: number;
    readonly criticalGuardActiveCount: number;
    readonly totalActiveUpkeepCostMicroUsd: string;
  };
  readonly obligations: {
    readonly openCommitmentsCount: number;
    readonly openSupportCasesCount: number;
    readonly totalOpenObligations: number;
  };
  readonly retirements: {
    readonly totalCount: number;
    readonly byDecision: Readonly<Record<AssetRetirementDecisionDto, number>>;
  };
}

export interface AssetRetirementBlockersDto {
  readonly activeConsumers: number;
  readonly unresolvedEffects: number;
  readonly openObligations: number;
  readonly unreleasedResources: number;
  readonly unsettledCosts: number;
  readonly untransferredResponsibilities: number;
  readonly unknownDependencies: number;
}

export interface AssetRetirementReadinessDto {
  readonly assetRef: string;
  readonly assetKind: string;
  readonly requestedCriticality: AssetCriticalityDto;
  readonly effectiveCriticality: AssetCriticalityDto;
  readonly lineageClosureComplete: boolean;
  readonly impactedRefs: readonly string[];
  readonly impactedCount: number;
  readonly impactClosureHash: string;
  readonly blockers: AssetRetirementBlockersDto;
  readonly decision: 'RETIRE_READY' | 'BLOCKED';
  readonly blockingReasons: readonly string[];
  readonly totalBlockers: number;
}

export interface AssetRetirementRecordDto {
  readonly retirementId: string;
  readonly companyId: string;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly criticality: AssetCriticalityDto;
  readonly lineageComplete: boolean;
  readonly impactedCount: number;
  readonly impactClosureHash: string;
  readonly blockers: AssetRetirementBlockersDto;
  readonly replacementRef: string | null;
  readonly decision: AssetRetirementDecisionDto;
  readonly approverPrincipalId: string;
  readonly reason: string;
  readonly recordedAtIso: string;
}

export const DEGRADATION_TIERS_LIST = [
  'FULL',
  'CAPACITY_LIMITED',
  'CORE_ONLY',
  'READ_ONLY',
  'SAFE_STOP',
] as const;

export type DegradationTierDto = (typeof DEGRADATION_TIERS_LIST)[number];
export type ContinuityDrillKindDto =
  | 'PROVIDER_DISCONNECT'
  | 'RATE_LIMIT_429'
  | 'QUOTA_EXHAUSTION'
  | 'MCP_DISCONNECT'
  | 'WORKER_DRAIN';
export type FailoverModeDto = 'REBUILD' | 'NATIVE_RESUME';
export type ContinuityFailureCauseDto =
  | 'CAPABILITY_INSUFFICIENT'
  | 'DATA_INSUFFICIENT'
  | 'PROVIDER_OUTAGE'
  | 'RATE_LIMIT_429'
  | 'TOOL_FAILURE'
  | 'POLICY_ERROR'
  | 'LEDGER_OR_AUTHZ_FAILURE';
export type ContinuityDrillVerdictDto = 'PASS' | 'FAIL' | 'UNKNOWN';

export interface ContinuityPlanDto {
  readonly planId: string;
  readonly companyId: string;
  readonly providerKey: string;
  readonly primaryAccountId: string;
  readonly fallbackTargets: readonly {
    readonly targetKey: string;
    readonly providerKey: string;
    readonly accountId?: string | null;
    readonly region?: string;
    readonly maxLatencyMs?: number;
    readonly failoverMode: FailoverModeDto;
  }[];
  readonly degradationTier: DegradationTierDto;
  readonly max429BackoffMs: number;
  readonly emergencyReserveSlots: number;
  readonly agingThresholdSeconds: number;
  readonly lastTestedAtIso: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface DegradationStateLogDto {
  readonly eventId: string;
  readonly companyId: string;
  readonly planId: string;
  readonly previousTier: DegradationTierDto;
  readonly nextTier: DegradationTierDto;
  readonly triggerReason: string;
  readonly actorPrincipalId: string;
  readonly recordedAtIso: string;
}

export interface CurrentDegradationStateDto {
  readonly companyId: string;
  readonly companyStopped: boolean;
  readonly overallTier: DegradationTierDto;
  readonly planCount: number;
  readonly safeStopPlanCount: number;
  readonly plans: readonly ContinuityPlanDto[];
  readonly recentEvents: readonly DegradationStateLogDto[];
}

export interface ContinuityDrillRecordDto {
  readonly drillId: string;
  readonly companyId: string;
  readonly planId: string;
  readonly drillKind: ContinuityDrillKindDto;
  readonly failureCause: ContinuityFailureCauseDto;
  readonly failoverMode: FailoverModeDto;
  readonly degradationTier: DegradationTierDto;
  readonly accountHopBlocked: boolean;
  readonly unknownActionsPreserved: boolean;
  readonly duplicateSendsPrevented: boolean;
  readonly quotaCapsPreserved: boolean;
  readonly reconciledBillingMicroUsd: string;
  readonly verdict: ContinuityDrillVerdictDto;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly executedByPrincipalId: string;
  readonly recordedAtIso: string;
}

export async function fetchOperationWindows(
  token: string,
  signal?: AbortSignal,
): Promise<readonly OperationWindowDto[]> {
  const data = await requestJson<{ readonly windows: readonly OperationWindowDto[] }>(
    '/api/maturity/windows',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.windows;
}

export async function registerOperationWindowApi(
  token: string,
  input: {
    readonly name: string;
    readonly businessScope: string;
    readonly windowDays: number;
    readonly baselineRef: string;
    readonly metricPolicyVersion: string;
    readonly objectives: OperationWindowObjectivesDto;
    readonly ownerPrincipalId: string;
    readonly evaluatorPrincipalId: string;
    readonly startImmediately?: boolean;
  },
): Promise<OperationWindowDto> {
  return await requestJson<OperationWindowDto>('/api/maturity/windows', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function transitionOperationWindowApi(
  token: string,
  windowId: string,
  input: {
    readonly expectedVersion: number;
    readonly nextStatus: OperationWindowStatusDto;
    readonly reason?: string;
  },
): Promise<OperationWindowDto> {
  return await requestJson<OperationWindowDto>(
    `/api/maturity/windows/${encodeURIComponent(windowId)}/transition`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function fetchSloSnapshots(
  token: string,
  windowId?: string,
  signal?: AbortSignal,
): Promise<readonly SloSnapshotDto[]> {
  const qs =
    windowId !== undefined && windowId.trim().length > 0
      ? `?windowId=${encodeURIComponent(windowId.trim())}`
      : '';
  const data = await requestJson<{ readonly snapshots: readonly SloSnapshotDto[] }>(
    `/api/maturity/snapshots${qs}`,
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.snapshots;
}

export async function captureSloSnapshotApi(
  token: string,
  windowId: string,
  input: {
    readonly cutoffAt?: string;
    readonly allHardGatesPassed?: boolean;
    readonly extraHumanMinutes?: number;
  },
): Promise<SloSnapshotDto> {
  return await requestJson<SloSnapshotDto>(
    `/api/maturity/windows/${encodeURIComponent(windowId)}/snapshots`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function fetchRetrospectives(
  token: string,
  windowId?: string,
  signal?: AbortSignal,
): Promise<readonly OperationalRetrospectiveDto[]> {
  const qs =
    windowId !== undefined && windowId.trim().length > 0
      ? `?windowId=${encodeURIComponent(windowId.trim())}`
      : '';
  const data = await requestJson<{
    readonly retrospectives: readonly OperationalRetrospectiveDto[];
  }>(`/api/maturity/retrospectives${qs}`, token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
  return data.retrospectives;
}

export async function recordRetrospectiveApi(
  token: string,
  windowId: string,
  input: {
    readonly snapshotId: string;
    readonly verdict: RetrospectiveVerdictDto;
    readonly findings: readonly string[];
    readonly proposalRefs: readonly string[];
    readonly evidenceRefs: readonly string[];
    readonly notes?: string;
  },
): Promise<OperationalRetrospectiveDto> {
  return await requestJson<OperationalRetrospectiveDto>(
    `/api/maturity/windows/${encodeURIComponent(windowId)}/retrospectives`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function fetchTechDebtItems(
  token: string,
  signal?: AbortSignal,
): Promise<readonly TechDebtItemDto[]> {
  const data = await requestJson<{ readonly items: readonly TechDebtItemDto[] }>(
    '/api/debt/items',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.items;
}

export async function registerTechDebtItemApi(
  token: string,
  input: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly criticality: AssetCriticalityDto;
    readonly ownerPrincipalId: string;
    readonly purpose: string;
    readonly maintenanceCommitment: string;
    readonly exitCriteria: string;
    readonly upkeepCostMicroUsd: string;
  },
): Promise<TechDebtItemDto> {
  return await requestJson<TechDebtItemDto>('/api/debt/items', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function transitionTechDebtItemApi(
  token: string,
  techDebtId: string,
  input: {
    readonly expectedVersion: number;
    readonly nextStatus: TechDebtStatusDto;
    readonly upkeepCostMicroUsd?: string;
    readonly reason?: string;
  },
): Promise<TechDebtItemDto> {
  return await requestJson<TechDebtItemDto>(
    `/api/debt/items/${encodeURIComponent(techDebtId)}/transition`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function fetchAssetInventoryHealth(
  token: string,
  signal?: AbortSignal,
): Promise<AssetInventoryHealthDto> {
  return await requestJson<AssetInventoryHealthDto>('/api/debt/inventory', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function evaluateAssetRetirementApi(
  token: string,
  input: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly criticality: AssetCriticalityDto;
    readonly explicitCriticalOverrideApproval?: boolean;
    readonly criticalOverrideReason?: string | null;
    readonly unknownDependenciesCount?: number;
  },
  signal?: AbortSignal,
): Promise<AssetRetirementReadinessDto> {
  return await requestJson<AssetRetirementReadinessDto>('/api/debt/retirements/evaluate', token, {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function executeAssetRetirementApi(
  token: string,
  input: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly criticality: AssetCriticalityDto;
    readonly replacementRef?: string | null;
    readonly reason: string;
    readonly explicitCriticalOverrideApproval?: boolean;
    readonly criticalOverrideReason?: string | null;
    readonly unknownDependenciesCount?: number;
  },
): Promise<AssetRetirementRecordDto> {
  return await requestJson<AssetRetirementRecordDto>('/api/debt/retirements/execute', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function restorePriorAssetVersionApi(
  token: string,
  input: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly priorRef: string;
    readonly approvedReplacementReleaseRef: string | null;
    readonly reason: string;
    readonly criticality?: AssetCriticalityDto;
  },
): Promise<AssetRetirementRecordDto> {
  return await requestJson<AssetRetirementRecordDto>('/api/debt/retirements/restore', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchAssetRetirements(
  token: string,
  signal?: AbortSignal,
): Promise<readonly AssetRetirementRecordDto[]> {
  const data = await requestJson<{ readonly retirements: readonly AssetRetirementRecordDto[] }>(
    '/api/debt/retirements',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.retirements;
}

export async function fetchContinuityPlans(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ContinuityPlanDto[]> {
  const data = await requestJson<{ readonly plans: readonly ContinuityPlanDto[] }>(
    '/api/continuity/plans',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.plans;
}

export async function registerContinuityPlanApi(
  token: string,
  input: {
    readonly providerKey: string;
    readonly primaryAccountId: string;
    readonly max429BackoffMs: number;
    readonly emergencyReserveSlots: number;
    readonly agingThresholdSeconds: number;
    readonly degradationTier?: DegradationTierDto;
  },
): Promise<ContinuityPlanDto> {
  return await requestJson<ContinuityPlanDto>('/api/continuity/plans', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      fallbackTargets: [],
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function transitionDegradationTierApi(
  token: string,
  planId: string,
  input: {
    readonly expectedVersion: number;
    readonly nextTier: DegradationTierDto;
    readonly triggerReason: string;
    readonly failureCause?: ContinuityFailureCauseDto;
  },
): Promise<unknown> {
  return await requestJson(
    `/api/continuity/plans/${encodeURIComponent(planId)}/degradation`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function executeContinuityDrillApi(
  token: string,
  planId: string,
  input: {
    readonly drillKind: ContinuityDrillKindDto;
    readonly failureCause: ContinuityFailureCauseDto;
    readonly requestedFailoverMode: FailoverModeDto;
    readonly accountSwitchAttempted: boolean;
    readonly retryUnknownAttempted?: boolean;
    readonly sourceCounters: {
      readonly stepSeq: number;
      readonly attemptSeq: number;
      readonly budgetLedgerSeq: number;
    };
    readonly targetCounters: {
      readonly stepSeq: number;
      readonly attemptSeq: number;
      readonly budgetLedgerSeq: number;
    };
    readonly sourceLeaseRef: string;
    readonly targetLeaseRef: string;
    readonly sourceManifestRef: string;
    readonly targetManifestRef: string;
    readonly backoffMs?: number;
    readonly applyDegradationTier?: boolean;
  },
): Promise<unknown> {
  return await requestJson(`/api/continuity/plans/${encodeURIComponent(planId)}/drills`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchContinuityDrills(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ContinuityDrillRecordDto[]> {
  const data = await requestJson<{ readonly drills: readonly ContinuityDrillRecordDto[] }>(
    '/api/continuity/drills',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.drills;
}

export async function fetchDegradationState(
  token: string,
  signal?: AbortSignal,
): Promise<CurrentDegradationStateDto> {
  return await requestJson<CurrentDegradationStateDto>('/api/continuity/degradation', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}


// --- Phase 6 M6 DTOs & API Helpers ---

export const WEIGHT_POLICY_MODES_LIST = ['MANUAL', 'HYBRID', 'AUTO'] as const;
export type WeightPolicyModeDto = (typeof WEIGHT_POLICY_MODES_LIST)[number];

export const WEIGHT_POLICY_OPERATIONS_LIST = [
  'FREEZE',
  'ROLLBACK_TO_BASELINE',
  'UNFREEZE',
] as const;
export type WeightPolicyOperationDto = (typeof WEIGHT_POLICY_OPERATIONS_LIST)[number];

export type CalibrationActionDto = 'HOLD' | 'ADJUST' | 'FREEZE_ROLLBACK';

export const COGNITIVE_TIERS_LIST = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const;
export type CognitiveTierDto = (typeof COGNITIVE_TIERS_LIST)[number];

export type CognitiveStrategyStatusDto =
  | 'DRAFT'
  | 'CANDIDATE'
  | 'ACTIVE'
  | 'FROZEN'
  | 'RETIRED';

export const COMPUTE_PLACEMENTS_LIST = [
  'LOCAL_GPU',
  'LOCAL_CPU',
  'REMOTE_GATEWAY',
  'EDGE',
] as const;
export type ComputePlacementDto = (typeof COMPUTE_PLACEMENTS_LIST)[number];

export type ComputePoolStatusDto = 'ONLINE' | 'DRAINING' | 'DEGRADED' | 'ISOLATED' | 'OFFLINE';
export type ComputeNodeStatusDto = 'ACTIVE' | 'DRAINING' | 'FENCED' | 'OFFLINE';
export type ComputeLeaseStateDto = 'ACTIVE' | 'RELEASED' | 'UNKNOWN_DISCONNECTED' | 'FENCED';

export type TrainingDatasetSplitDto = 'TRAIN' | 'VALIDATION';
export type TrainingDatasetStatusDto = 'DRAFT' | 'VERIFIED' | 'TAINTED_REVOKED' | 'EXPIRED';
export type DistillationJobStatusDto =
  | 'PENDING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'STOPPED_BUDGET'
  | 'STOPPED_NO_GAIN'
  | 'TAINTED_ABORTED';
export type DistillationCheckpointStatusDto =
  | 'EVALUATING'
  | 'APPROVED_CANDIDATE'
  | 'REGISTERED_MODEL'
  | 'QUARANTINED'
  | 'RETIRED';

export interface WeightBoundsDto {
  readonly minWeightBps: number;
  readonly maxWeightBps: number;
  readonly maxStepDeltaBps: number;
}

export interface RoutingWeightPolicyDto {
  readonly policyId: string;
  readonly companyId: string;
  readonly scope: string;
  readonly mode: WeightPolicyModeDto;
  readonly frozen: boolean;
  readonly bounds: WeightBoundsDto;
  readonly fixedWeights: Readonly<Record<string, number>>;
  readonly activeWeights: Readonly<Record<string, number>>;
  readonly explorationCapMicroUsd: string;
  readonly explorationSpentMicroUsd: string;
  readonly cooldownSeconds: number;
  readonly minSampleSize: number;
  readonly hysteresisMinGainBps: number;
  readonly qualityFloorBps: number;
  readonly approvalRef: string;
  readonly policyDigest: string;
  readonly lastCalibratedAtIso: string | null;
  readonly approvedByPrincipalId: string;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CalibrationSnapshotDto {
  readonly snapshotId: string;
  readonly companyId: string;
  readonly policyId: string;
  readonly profileKey: string;
  readonly domain: string;
  readonly providerVersionTag: string;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly qualityLowerBoundBps: number;
  readonly action: CalibrationActionDto;
  readonly previousWeightBps: number;
  readonly nextWeightBps: number;
  readonly deltaBps: number;
  readonly reasons: readonly string[];
  readonly snapshotDigest: string;
  readonly recordedByPrincipalId: string;
  readonly recordedAtIso: string;
}

export interface CognitiveStrategyRagConfigDto {
  readonly rrfK?: number;
  readonly maxRetrievalRounds?: number;
  readonly useReranker?: boolean;
  readonly contextTokenBudget?: number;
}

export interface CognitiveStrategyCapabilitiesDto {
  readonly allowedResidencies: readonly string[];
  readonly supportedModalities: readonly string[];
  readonly supportsStructuredOutput: boolean;
  readonly supportsTools: boolean;
  readonly supportsReasoningEffort: boolean;
  readonly versionPinned: boolean;
}

export interface CognitiveStrategyCostProfileDto {
  readonly inferenceCostMicroUsd: string;
  readonly retrievalCostMicroUsd: string;
  readonly toolCostMicroUsd: string;
  readonly verificationCostMicroUsd: string;
  readonly reworkProbUpperBps: number;
  readonly reworkCostMicroUsd: string;
  readonly delayLossMicroUsd: string;
  readonly scarceQuotaOpportunityCostMicroUsd: string;
  readonly tailLatencyMs: number;
}

export interface CognitiveStrategyDto {
  readonly strategyId: string;
  readonly companyId: string;
  readonly name: string;
  readonly domain: string;
  readonly tier: CognitiveTierDto;
  readonly modelRef: string | null;
  readonly deterministicProgramRef: string | null;
  readonly ragConfig: CognitiveStrategyRagConfigDto;
  readonly capabilities: CognitiveStrategyCapabilitiesDto;
  readonly costProfile: CognitiveStrategyCostProfileDto;
  readonly verificationTier: string;
  readonly reasoningEffort: string;
  readonly dataResidency: string;
  readonly qualityLowerBoundBps: number;
  readonly fitScoreBps: number;
  readonly status: CognitiveStrategyStatusDto;
  readonly experimentId: string | null;
  readonly approvedByPrincipalId: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface SpeculativeBranchDto {
  readonly branchRef: string;
  readonly costMicroUsd: string;
  readonly verifiedPassed: boolean;
  readonly qualityScoreBps: number;
  readonly attemptedExternalSideEffect: boolean;
}

export interface SpeculativeExecutionRunDto {
  readonly speculativeRunId: string;
  readonly companyId: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly sandboxIsolated: true;
  readonly externalSideEffectsBlocked: true;
  readonly branchCount: number;
  readonly winnerBranchRef: string | null;
  readonly discardedBranchRefs: readonly string[];
  readonly rootBudgetCapMicroUsd: string;
  readonly totalBranchesCostMicroUsd: string;
  readonly losersMustNotPublish: true;
  readonly branches: readonly SpeculativeBranchDto[];
  readonly recordedByPrincipalId: string;
  readonly recordedAtIso: string;
}

export interface ComputePoolDto {
  readonly poolId: string;
  readonly companyId: string;
  readonly poolKey: string;
  readonly placement: ComputePlacementDto;
  readonly region: string;
  readonly dataResidencyPolicy: string;
  readonly isolationLevel: string;
  readonly vramCapacityMb: number;
  readonly observedVramMb: number | null;
  readonly vramReservedMb: number;
  readonly slotCapacity: number;
  readonly observedSlots: number | null;
  readonly slotsReserved: number;
  readonly emergencyReserveSlots: number;
  readonly maxTempCelsius: number;
  readonly observedTempCelsius: number | null;
  readonly maxObservationAgeSec: number;
  readonly observedAtIso: string | null;
  readonly capacityEvidenceRef: string | null;
  readonly hwAmortizationMicroUsdPerHour: string;
  readonly energyMicroUsdPerHour: string;
  readonly status: ComputePoolStatusDto;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ComputeNodeDto {
  readonly nodeId: string;
  readonly companyId: string;
  readonly poolId: string;
  readonly servicePrincipalId: string;
  readonly deploymentVersion: string;
  readonly failureDomain: string;
  readonly bootNonce: string;
  readonly activeSessionRef: string;
  readonly status: ComputeNodeStatusDto;
  readonly lastHeartbeatAtIso: string;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ComputeLeaseDto {
  readonly leaseId: string;
  readonly companyId: string;
  readonly poolId: string;
  readonly nodeId: string | null;
  readonly holderPrincipalId: string;
  readonly taskId: string | null;
  readonly stepId: string | null;
  readonly vramReservedMb: number;
  readonly slotsReserved: number;
  readonly state: ComputeLeaseStateDto;
  readonly leaseEpoch: string;
  readonly fallbackUsed: boolean;
  readonly fallbackTargetRef: string | null;
  readonly releaseEvidenceRef: string | null;
  readonly releasedAtIso: string | null;
  readonly amortizedCostMicroUsd: string;
  readonly acquiredAtIso: string;
  readonly updatedAtIso: string;
}

export interface TrainingDatasetDto {
  readonly datasetId: string;
  readonly companyId: string;
  readonly name: string;
  readonly split: TrainingDatasetSplitDto;
  readonly rightsRef: string;
  readonly providerTosAllowsDistillation: boolean;
  readonly piiCleared: boolean;
  readonly residencyRegion: string;
  readonly status: TrainingDatasetStatusDto;
  readonly sourceRefs: readonly string[];
  readonly datasetDigest: string;
  readonly expiresAtIso: string;
  readonly createdByPrincipalId: string;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface DistillationJobDto {
  readonly jobId: string;
  readonly companyId: string;
  readonly datasetId: string;
  readonly teacherModelRef: string;
  readonly studentBaseRef: string;
  readonly baselineComparisonRef: string;
  readonly researchBudgetCapMicroUsd: string;
  readonly actualCostMicroUsd: string;
  readonly status: DistillationJobStatusDto;
  readonly ownerPrincipalId: string;
  readonly evaluatorPrincipalId: string;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface DistillationCheckpointDto {
  readonly checkpointId: string;
  readonly companyId: string;
  readonly jobId: string;
  readonly datasetId: string;
  readonly ownerPrincipalId: string;
  readonly artifactDigest: string;
  readonly holdoutEvalId: string | null;
  readonly evaluatorPrincipalId: string | null;
  readonly holdoutNonInferior: boolean;
  readonly netEconomicGainMicroUsd: string;
  readonly status: DistillationCheckpointStatusDto;
  readonly registeredCapabilityId: string | null;
  readonly approvedByPrincipalId: string | null;
  readonly quarantineReason: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface RevokeTrainingSourceResultDto {
  readonly revokedSourceRef: string;
  readonly lineageClosureComplete: boolean;
  readonly taintedDatasetIds: readonly string[];
  readonly abortedJobIds: readonly string[];
  readonly quarantinedCheckpointIds: readonly string[];
  readonly quarantinedCapabilityIds: readonly string[];
  readonly disclosureNote: string;
}

export async function fetchWeightPolicies(
  token: string,
  signal?: AbortSignal,
): Promise<readonly RoutingWeightPolicyDto[]> {
  const data = await requestJson<{ readonly policies: readonly RoutingWeightPolicyDto[] }>(
    '/api/optimize/weight-policies',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.policies;
}

export async function registerWeightPolicyApi(
  token: string,
  input: {
    readonly scope: string;
    readonly mode: WeightPolicyModeDto;
    readonly bounds: WeightBoundsDto;
    readonly fixedWeights: Readonly<Record<string, number>>;
    readonly explorationCapMicroUsd: string;
    readonly cooldownSeconds: number;
    readonly minSampleSize: number;
    readonly hysteresisMinGainBps: number;
    readonly qualityFloorBps: number;
    readonly approvalRef: string;
    readonly expectedVersion?: number;
  },
): Promise<RoutingWeightPolicyDto> {
  return await requestJson<RoutingWeightPolicyDto>('/api/optimize/weight-policies', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function runCalibrationApi(
  token: string,
  policyId: string,
  input: {
    readonly profileKey: string;
    readonly domain: string;
    readonly providerAccountId: string;
    readonly proposedWeightBps: number;
    readonly providerVersionTag?: string;
    readonly sampleSize?: number;
    readonly observedPasses?: number;
    readonly unknownCount?: number;
    readonly candidateNetGainBps?: number;
    readonly versionDriftDetected?: boolean;
  },
): Promise<unknown> {
  return await requestJson(
    `/api/optimize/weight-policies/${encodeURIComponent(policyId)}/calibrate`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        profileKey: input.profileKey,
        domain: input.domain,
        providerAccountId: input.providerAccountId,
        proposedWeightBps: input.proposedWeightBps,
        ...(input.providerVersionTag !== undefined
          ? { providerVersionTag: input.providerVersionTag }
          : {}),
        ...(input.sampleSize !== undefined ? { sampleSize: input.sampleSize } : {}),
        ...(input.observedPasses !== undefined ? { observedPasses: input.observedPasses } : {}),
        ...(input.unknownCount !== undefined ? { unknownCount: input.unknownCount } : {}),
        ...(input.candidateNetGainBps !== undefined
          ? { candidateNetGainBps: input.candidateNetGainBps }
          : {}),
        ...(input.versionDriftDetected !== undefined
          ? { versionDriftDetected: input.versionDriftDetected }
          : {}),
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function freezeOrRollbackWeightPolicyApi(
  token: string,
  policyId: string,
  input: {
    readonly expectedVersion: number;
    readonly operation: WeightPolicyOperationDto;
    readonly reason: string;
  },
): Promise<RoutingWeightPolicyDto> {
  return await requestJson<RoutingWeightPolicyDto>(
    `/api/optimize/weight-policies/${encodeURIComponent(policyId)}/freeze-rollback`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function fetchCalibrationSnapshots(
  token: string,
  signal?: AbortSignal,
): Promise<readonly CalibrationSnapshotDto[]> {
  const data = await requestJson<{ readonly snapshots: readonly CalibrationSnapshotDto[] }>(
    '/api/optimize/calibration-snapshots',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.snapshots;
}

export async function fetchCognitiveStrategies(
  token: string,
  signal?: AbortSignal,
): Promise<readonly CognitiveStrategyDto[]> {
  const data = await requestJson<{ readonly strategies: readonly CognitiveStrategyDto[] }>(
    '/api/optimize/strategies',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.strategies;
}

export async function registerCognitiveStrategyApi(
  token: string,
  input: {
    readonly name: string;
    readonly domain: string;
    readonly tier: CognitiveTierDto;
    readonly modelRef?: string | null;
    readonly deterministicProgramRef?: string | null;
    readonly ragConfig: CognitiveStrategyRagConfigDto;
    readonly capabilities: CognitiveStrategyCapabilitiesDto;
    readonly costProfile: CognitiveStrategyCostProfileDto;
    readonly verificationTier: string;
    readonly reasoningEffort: string;
    readonly dataResidency: string;
    readonly qualityLowerBoundBps: number;
    readonly fitScoreBps: number;
    readonly initialStatus?: 'DRAFT' | 'CANDIDATE';
  },
): Promise<CognitiveStrategyDto> {
  return await requestJson<CognitiveStrategyDto>('/api/optimize/strategies', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function promoteCognitiveStrategyApi(
  token: string,
  strategyId: string,
  input: {
    readonly expectedVersion: number;
    readonly nextStatus: 'CANDIDATE' | 'ACTIVE' | 'FROZEN' | 'RETIRED';
    readonly experimentId?: string;
    readonly minHoldoutSamples?: number;
    readonly qualityFloorBps?: number;
    readonly reason?: string;
  },
): Promise<CognitiveStrategyDto> {
  return await requestJson<CognitiveStrategyDto>(
    `/api/optimize/strategies/${encodeURIComponent(strategyId)}/promote`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function selectOptimalCognitiveStrategyApi(
  token: string,
  input: {
    readonly domain: string;
    readonly requirements: {
      readonly requiredResidency: string;
      readonly requiredModalities: readonly string[];
      readonly requiresStructuredOutput: boolean;
      readonly requiresTools: boolean;
      readonly requiresReasoningEffort: boolean;
      readonly deterministicCapable: boolean;
      readonly qualityFloorBps: number;
      readonly deadlineMs: number;
      readonly maxBudgetMicroUsd: string;
    };
    readonly includeCandidates?: boolean;
    readonly unavailablePoolResidencies?: readonly string[];
    readonly authorizedStrategyIds?: readonly string[];
  },
  signal?: AbortSignal,
): Promise<unknown> {
  return await requestJson('/api/optimize/strategies/select', token, {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchSpeculativeRuns(
  token: string,
  signal?: AbortSignal,
): Promise<readonly SpeculativeExecutionRunDto[]> {
  const data = await requestJson<{ readonly runs: readonly SpeculativeExecutionRunDto[] }>(
    '/api/optimize/speculative-runs',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.runs;
}

export async function fetchComputePools(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ComputePoolDto[]> {
  const data = await requestJson<{ readonly pools: readonly ComputePoolDto[] }>(
    '/api/compute/pools',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.pools;
}

export async function registerComputePoolApi(
  token: string,
  input: {
    readonly poolKey: string;
    readonly placement: ComputePlacementDto;
    readonly region: string;
    readonly dataResidencyPolicy: string;
    readonly isolationLevel: string;
    readonly vramCapacityMb: number;
    readonly slotCapacity: number;
    readonly emergencyReserveSlots: number;
    readonly maxTempCelsius: number;
    readonly maxObservationAgeSec: number;
    readonly hwAmortizationMicroUsdPerHour: string;
    readonly energyMicroUsdPerHour: string;
    readonly status?: ComputePoolStatusDto;
    readonly expectedVersion?: number;
  },
): Promise<ComputePoolDto> {
  return await requestJson<ComputePoolDto>('/api/compute/pools', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function updateComputePoolObservationApi(
  token: string,
  poolId: string,
  input: {
    readonly expectedVersion: number;
    readonly observedVramMb: number | null;
    readonly observedSlots: number | null;
    readonly observedTempCelsius: number | null;
    readonly capacityEvidenceRef: string;
    readonly observedAtIso?: string;
  },
): Promise<ComputePoolDto> {
  return await requestJson<ComputePoolDto>(
    `/api/compute/pools/${encodeURIComponent(poolId)}/observation`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function fetchComputeNodes(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ComputeNodeDto[]> {
  const data = await requestJson<{ readonly nodes: readonly ComputeNodeDto[] }>(
    '/api/compute/nodes',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.nodes;
}

export async function fetchComputeLeases(
  token: string,
  signal?: AbortSignal,
): Promise<readonly ComputeLeaseDto[]> {
  const data = await requestJson<{ readonly leases: readonly ComputeLeaseDto[] }>(
    '/api/compute/leases',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.leases;
}

export async function acquireComputeLeaseApi(
  token: string,
  input: {
    readonly poolId: string;
    readonly nodeId?: string | null;
    readonly holderPrincipalId: string;
    readonly taskId?: string | null;
    readonly stepId?: string | null;
    readonly requiredVramMb: number;
    readonly requiredSlots: number;
    readonly isEmergency: boolean;
    readonly requiredResidency: string;
    readonly allowRemoteFallback: boolean;
    readonly remoteResidencyAllowed?: boolean;
    readonly fallback?: {
      readonly targetPoolId: string;
      readonly contextRebuilt: boolean;
      readonly tokenizerRecalculated: boolean;
      readonly qualityFloorVerified: boolean;
      readonly remoteResidencyAllowed?: boolean;
    };
  },
): Promise<unknown> {
  return await requestJson('/api/compute/leases/acquire', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function markComputeLeaseUnknownApi(
  token: string,
  leaseId: string,
  input: {
    readonly reason: string;
  },
): Promise<ComputeLeaseDto> {
  return await requestJson<ComputeLeaseDto>(
    `/api/compute/leases/${encodeURIComponent(leaseId)}/mark-unknown`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

export async function releaseComputeLeaseApi(
  token: string,
  leaseId: string,
  input: {
    readonly releaseEvidenceRef: string;
    readonly durationMsOverride?: number;
    readonly consumers?: readonly { readonly consumerId: string; readonly weight: string }[];
  },
): Promise<unknown> {
  return await requestJson(`/api/compute/leases/${encodeURIComponent(leaseId)}/release`, token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchTrainingDatasets(
  token: string,
  signal?: AbortSignal,
): Promise<readonly TrainingDatasetDto[]> {
  const data = await requestJson<{ readonly datasets: readonly TrainingDatasetDto[] }>(
    '/api/distill/datasets',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.datasets;
}

export async function registerTrainingDatasetApi(
  token: string,
  input: {
    readonly name: string;
    readonly split: string;
    readonly rightsRef: string;
    readonly providerTosAllowsDistillation: boolean;
    readonly piiCleared: boolean;
    readonly residencyRegion: string;
    readonly sourceRefs: readonly string[];
    readonly expiresAtIso: string;
  },
): Promise<TrainingDatasetDto> {
  return await requestJson<TrainingDatasetDto>('/api/distill/datasets', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchDistillationJobs(
  token: string,
  signal?: AbortSignal,
): Promise<readonly DistillationJobDto[]> {
  const data = await requestJson<{ readonly jobs: readonly DistillationJobDto[] }>(
    '/api/distill/jobs',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.jobs;
}

export async function createDistillationJobApi(
  token: string,
  input: {
    readonly datasetId: string;
    readonly teacherModelRef: string;
    readonly studentBaseRef: string;
    readonly baselineComparisonRef: string;
    readonly researchBudgetCapMicroUsd: string;
    readonly ownerPrincipalId: string;
    readonly evaluatorPrincipalId: string;
    readonly actualCostMicroUsd?: string;
  },
): Promise<DistillationJobDto> {
  return await requestJson<DistillationJobDto>('/api/distill/jobs', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchDistillationCheckpoints(
  token: string,
  signal?: AbortSignal,
): Promise<readonly DistillationCheckpointDto[]> {
  const data = await requestJson<{ readonly checkpoints: readonly DistillationCheckpointDto[] }>(
    '/api/distill/checkpoints',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.checkpoints;
}

export async function revokeTrainingSourceApi(
  token: string,
  input: {
    readonly revokedSourceRef: string;
    readonly reason: string;
    readonly maxLineageNodes?: number;
  },
): Promise<RevokeTrainingSourceResultDto> {
  return await requestJson<RevokeTrainingSourceResultDto>('/api/distill/revoke-source', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

// --- Phase 7 M7: Controlled Self-R&D, Isolated Staging/CI & Canary Rollback DTOs ---

export type DiagnosisSignalSourceDto =
  | 'SLO_BURN'
  | 'EXECUTION_FRICTION'
  | 'REPLAY_DIVERGENCE'
  | 'COMPLEXITY_COST';

export type DiagnosisSeverityDto = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type SystemProposalStatusDto =
  | 'DRAFT'
  | 'REVIEW'
  | 'EXPERIMENT'
  | 'CANARY'
  | 'ACTIVE'
  | 'REJECTED'
  | 'QUARANTINED'
  | 'ROLLED_BACK';

export type RdRuntimeStateDto =
  | 'NOT_STARTED'
  | 'DISPATCHED'
  | 'COMPLETED'
  | 'UNKNOWN'
  | 'CANCEL_REQUESTED'
  | 'FAILED';

export type ReleaseDecisionKindDto = 'REJECT' | 'CANARY' | 'PROMOTE' | 'REVOKE';

export type CanaryRolloutStatusDto =
  | 'CANARY_ACTIVE'
  | 'EXPANDING'
  | 'PROMOTED'
  | 'AUTO_ROLLED_BACK'
  | 'HALTED_MIGRATION'
  | 'QUARANTINED';

export type CanaryGuardActionDto =
  | 'CONTINUE'
  | 'EXPAND'
  | 'AUTO_ROLLBACK_QUARANTINE'
  | 'HALT_INCOMPATIBLE_MIGRATION';

export interface SelfDiagnosisFindingDto {
  readonly findingId: string;
  readonly companyId: string;
  readonly signalKey: string;
  readonly signalSource: DiagnosisSignalSourceDto;
  readonly severity: DiagnosisSeverityDto;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly reusableCapabilityChecked: boolean;
  readonly reusableCapabilitySlugs: readonly string[];
  readonly reuseExistingFirst: boolean;
  readonly measuredCostMicroUsd: string;
  readonly latencyP95Ms: number;
  readonly occurrenceCount: number;
  readonly findingDigest: string;
  readonly recordedByPrincipalId: string;
  readonly recordedAtIso: string;
}

export interface RejectedDiagnosisSignalDto {
  readonly signalKey: string;
  readonly source: DiagnosisSignalSourceDto;
  readonly severity: DiagnosisSeverityDto;
  readonly reasons: readonly string[];
}

export interface RunSelfDiagnosisScanResultDto {
  readonly findings: readonly SelfDiagnosisFindingDto[];
  readonly rejectedSignals: readonly RejectedDiagnosisSignalDto[];
  readonly activeCapabilityCount: number;
}

export interface SystemRollbackPlanDto {
  readonly previousReleaseRef: string;
  readonly dataMigrationCompatible: boolean;
  readonly reconcileNotes?: string;
}

export interface SystemChangeProposalDto {
  readonly proposalId: string;
  readonly companyId: string;
  readonly findingId: string;
  readonly title: string;
  readonly baseRelease: string;
  readonly baselineHash: string;
  readonly candidateHash: string | null;
  readonly diffDigest: string | null;
  readonly scopeRef: string;
  readonly mutexGroup: string | null;
  readonly coupledSubsystems: readonly string[];
  readonly riskLevel: DiagnosisSeverityDto;
  readonly evidenceRefs: readonly string[];
  readonly targetMetrics: Readonly<Record<string, unknown>>;
  readonly dependencyClosureHash: string;
  readonly lineageComplete: boolean;
  readonly costCapMicroUsd: string;
  readonly trafficCapBps: number;
  readonly rollbackPlan: SystemRollbackPlanDto;
  readonly rdClientRequestKey: string | null;
  readonly rdRuntimeState: RdRuntimeStateDto;
  readonly proposerPrincipalId: string;
  readonly implementerPrincipalId: string;
  readonly status: SystemProposalStatusDto;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface BuildAttestationDto {
  readonly attestationId: string;
  readonly companyId: string;
  readonly proposalId: string;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly scopeRef: string;
  readonly sourceDigest: string;
  readonly diffDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
  readonly networkMode: 'none';
  readonly prodCredsPresent: false;
  readonly firewallPassed: boolean;
  readonly astBlastRadius: Readonly<Record<string, unknown>>;
  readonly proposerPrincipalId: string;
  readonly implementerPrincipalId: string;
  readonly verifierPrincipalId: string;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly verdict: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly rdCostMicroUsd: string;
  readonly ciCostMicroUsd: string;
  readonly attestationDigest: string;
  readonly recordedAtIso: string;
}

export interface SystemReleaseDecisionDto {
  readonly decisionId: string;
  readonly companyId: string;
  readonly proposalId: string;
  readonly attestationId: string;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly scopeRef: string;
  readonly decision: ReleaseDecisionKindDto;
  readonly proposerPrincipalId: string;
  readonly implementerPrincipalId: string;
  readonly verifierPrincipalId: string;
  readonly approverPrincipalId: string;
  readonly rolloutPolicy: Readonly<Record<string, unknown>>;
  readonly fullCostComparison: Readonly<Record<string, unknown>>;
  readonly netSavingsMicroUsd: string;
  readonly expiresAtIso: string;
  readonly recordedAtIso: string;
  readonly decisionDigest: string;
}

export interface CanaryRolloutStateDto {
  readonly rolloutId: string;
  readonly companyId: string;
  readonly proposalId: string;
  readonly releaseDecisionId: string;
  readonly mutexGroup: string | null;
  readonly currentTrafficBps: number;
  readonly trafficCapBps: number;
  readonly cumulativeCostMicroUsd: string;
  readonly costCapMicroUsd: string;
  readonly status: CanaryRolloutStatusDto;
  readonly fencedWorkerEpoch: string;
  readonly unresolvedExternalEffectsCount: number;
  readonly historicalFactsPreserved: boolean;
  readonly rollbackReason: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CanaryTelemetryObservationDto {
  readonly observationId: string;
  readonly companyId: string;
  readonly rolloutId: string;
  readonly observedTrafficBps: number;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly errorBudgetRemainingBps: number;
  readonly sloBreached: boolean;
  readonly securityAlert: boolean;
  readonly qualityRegression: boolean;
  readonly incompatibleDataMigration: boolean;
  readonly incrementalCostMicroUsd: string;
  readonly actionTaken: CanaryGuardActionDto;
  readonly recordedByPrincipalId: string;
  readonly recordedAtIso: string;
}

export interface RollbackExecutionLogDto {
  readonly rollbackLogId: string;
  readonly companyId: string;
  readonly proposalId: string;
  readonly rolloutId: string;
  readonly previousReleaseRef: string;
  readonly dataMigrationCompatible: boolean;
  readonly fencedWorkerCount: number;
  readonly fencedWorkerEpoch: string;
  readonly reconcileRefs: readonly string[];
  readonly historicalFactsPreserved: boolean;
  readonly irreversibleEffectsReconciled: boolean;
  readonly executedByPrincipalId: string;
  readonly reason: string;
  readonly recordedAtIso: string;
}

export interface ManualSystemRollbackResultDto {
  readonly rollout: CanaryRolloutStateDto;
  readonly proposal: SystemChangeProposalDto;
  readonly rollbackLog: RollbackExecutionLogDto;
  readonly haltedForIncompatibleMigration: boolean;
}

export async function runSelfDiagnosisScanApi(
  token: string,
  input: {
    readonly lookbackHours?: number;
    readonly sloErrorBudgetThresholdBps?: number;
    readonly minRepetitionCount?: number;
    readonly costAnomalyThresholdMicroUsd?: string;
  },
): Promise<RunSelfDiagnosisScanResultDto> {
  return await requestJson<RunSelfDiagnosisScanResultDto>('/api/self-rd/diagnose', token, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function fetchDiagnosisFindings(
  token: string,
  signal?: AbortSignal,
): Promise<readonly SelfDiagnosisFindingDto[]> {
  const data = await requestJson<{ readonly findings: readonly SelfDiagnosisFindingDto[] }>(
    '/api/self-rd/findings',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.findings;
}

export async function fetchSystemChangeProposals(
  token: string,
  signal?: AbortSignal,
): Promise<readonly SystemChangeProposalDto[]> {
  const data = await requestJson<{ readonly proposals: readonly SystemChangeProposalDto[] }>(
    '/api/self-rd/proposals',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.proposals;
}

export async function fetchBuildAttestations(
  token: string,
  signal?: AbortSignal,
): Promise<readonly BuildAttestationDto[]> {
  const data = await requestJson<{ readonly attestations: readonly BuildAttestationDto[] }>(
    '/api/self-rd/attestations',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.attestations;
}

export async function fetchReleaseDecisions(
  token: string,
  signal?: AbortSignal,
): Promise<readonly SystemReleaseDecisionDto[]> {
  const data = await requestJson<{ readonly decisions: readonly SystemReleaseDecisionDto[] }>(
    '/api/self-rd/decisions',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.decisions;
}

export async function fetchCanaryRollouts(
  token: string,
  signal?: AbortSignal,
): Promise<readonly CanaryRolloutStateDto[]> {
  const data = await requestJson<{ readonly rollouts: readonly CanaryRolloutStateDto[] }>(
    '/api/self-rd/rollouts',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.rollouts;
}

export async function fetchCanaryTelemetry(
  token: string,
  signal?: AbortSignal,
): Promise<readonly CanaryTelemetryObservationDto[]> {
  const data = await requestJson<{
    readonly observations: readonly CanaryTelemetryObservationDto[];
  }>('/api/self-rd/telemetry', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
  return data.observations;
}

export async function fetchRollbackLogs(
  token: string,
  signal?: AbortSignal,
): Promise<readonly RollbackExecutionLogDto[]> {
  const data = await requestJson<{ readonly rollbacks: readonly RollbackExecutionLogDto[] }>(
    '/api/self-rd/rollbacks',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.rollbacks;
}

export async function executeManualSystemRollbackApi(
  token: string,
  rolloutId: string,
  input: {
    readonly reason: string;
    readonly reconcileRefs?: readonly string[];
    readonly markIrreversibleReconciled?: boolean;
  },
): Promise<ManualSystemRollbackResultDto> {
  return await requestJson<ManualSystemRollbackResultDto>(
    `/api/self-rd/rollouts/${encodeURIComponent(rolloutId)}/rollback`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        idempotencyKey: newIdempotencyKey(),
      }),
    },
  );
}

// --- External MCP Connectors & Managed Browser DTOs & APIs ---

export interface ExternalMcpToolSummaryDto {
  readonly name: string;
  readonly remoteName: string;
  readonly description: string;
  readonly riskTier: 'T0' | 'T1' | 'T2' | 'T3';
  readonly sideEffect: 'read' | 'write';
}

export interface ExternalMcpServerDto {
  readonly serverId: string;
  readonly displayName: string;
  readonly transport: 'stdio' | 'http';
  readonly preset: 'playwright-browser' | null;
  readonly status: 'disconnected' | 'connecting' | 'connected' | 'error';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly profileDir?: string;
  readonly toolCount: number;
  readonly tools: readonly ExternalMcpToolSummaryDto[];
  readonly lastError: string | null;
  readonly connectedAtIso: string | null;
}

export interface ExternalMcpServersResponseDto {
  readonly servers: readonly ExternalMcpServerDto[];
  readonly totalExternalTools: number;
  readonly browserProfilesBaseDir: string;
}

export type ConnectExternalMcpServerInput =
  | {
      readonly preset: 'playwright-browser';
      readonly serverId?: string;
      readonly displayName?: string;
      readonly profileName?: string;
      readonly browser?: 'chrome' | 'msedge';
    }
  | {
      readonly transport: 'stdio';
      readonly serverId: string;
      readonly displayName?: string;
      readonly command: string;
      readonly args?: readonly string[];
    }
  | {
      readonly transport: 'http';
      readonly serverId: string;
      readonly displayName?: string;
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface DisconnectExternalMcpServerResponseDto {
  readonly serverId: string;
  readonly disconnected: boolean;
  readonly removedToolsCount: number;
}

export interface OpenBrowserMcpLoginResponseDto {
  readonly serverId: string;
  readonly url: string;
  readonly toolName: string;
  readonly message: string;
}

export async function fetchExternalMcpServers(
  token: string,
  signal?: AbortSignal,
): Promise<ExternalMcpServersResponseDto> {
  return await requestJson<ExternalMcpServersResponseDto>('/api/mcp/servers', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function connectExternalMcpServerApi(
  token: string,
  input: ConnectExternalMcpServerInput,
  signal?: AbortSignal,
): Promise<ExternalMcpServerDto> {
  const data = await requestJson<{ readonly server: ExternalMcpServerDto }>(
    '/api/mcp/servers',
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify(input),
    },
  );
  return data.server;
}

export async function disconnectExternalMcpServerApi(
  token: string,
  serverId: string,
  signal?: AbortSignal,
): Promise<DisconnectExternalMcpServerResponseDto> {
  return await requestJson<DisconnectExternalMcpServerResponseDto>(
    `/api/mcp/servers/${encodeURIComponent(serverId)}/disconnect`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({}),
    },
  );
}

export interface ReconnectExternalMcpServerInput {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly url?: string;
}

export async function reconnectExternalMcpServerApi(
  token: string,
  serverId: string,
  input: ReconnectExternalMcpServerInput = {},
  signal?: AbortSignal,
): Promise<ExternalMcpServerDto> {
  const data = await requestJson<{ readonly server: ExternalMcpServerDto }>(
    `/api/mcp/servers/${encodeURIComponent(serverId)}/reconnect`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify(input),
    },
  );
  return data.server;
}

export async function openBrowserMcpLoginApi(
  token: string,
  serverId: string,
  url: string,
  signal?: AbortSignal,
): Promise<OpenBrowserMcpLoginResponseDto> {
  return await requestJson<OpenBrowserMcpLoginResponseDto>(
    `/api/mcp/servers/${encodeURIComponent(serverId)}/open-login`,
    token,
    {
      method: 'POST',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({ url }),
    },
  );
}
