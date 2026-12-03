import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import {
  OpcApiError,
  answerClarificationApi,
  approvePendingActionByReviewRef,
  cancelTaskInDeskApi,
  createOrOpenFounderThreadApi,
  dispatchProposalInThreadApi,
  fetchThreadMessagesApi,
  formatUserFacingError,
  listFounderThreadsApi,
  newIdempotencyKey,
  pauseTaskInDeskApi,
  replanTaskInDeskApi,
  resumeTaskInDeskApi,
  sendFounderDeskChatApi,
  transitionTaskApi,
  uploadFounderAttachmentApi,
  verifyStepApi,
  type ApiErrorBody,
  type CancelTaskInDeskResponseDto,
  type FounderDeskChatMessageDto,
  type FounderDeskChatResponseDto,
  type FounderTaskThreadItemDto,
  type FounderThreadSummaryDto,
  type MediaAttachmentPublicDto,
  type OpenClarificationDto,
  type PendingApprovalDto,
  type ProposalIntensity,
  type PublicDispatchSnapshotDto,
  type PublicProposalDto,
  type SessionIdentityDto,
  type TaskDeliverableStepUserDto,
  type TaskDeliverablesUserDto,
  type TaskDto,
  type ThreadMessagesResponseDto,
} from '../../api';
import {
  ACTIVE_THREAD_STORAGE_PREFIX,
  isUnauthorizedApiError,
  useAuth,
} from '../../app/providers/AuthProvider';
import { useWorkspacePrefs } from '../../app/providers/ThemeProvider';
import {
  useWorkspaceData,
  type FrozenFounderDeskChatBodyDto,
  type GuardState,
  type SessionPendingChatSend,
} from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import { evaluateApprovalEligibility } from '../../design-system/status/approval-policy';
import { buildTaskFingerprint } from '../../design-system/status/status-map';
import {
  THREAD_PAGE_SIZE,
  buildDraftFromProposal,
  getActiveThreadStorageKey,
  getCapabilityBlockerAlternatives,
  hasValidRevisionBaseVersions,
  isAbortError,
  isProposalTurnBlocked,
  mapThreadMessageToTurn,
  mergeAttachmentsUnique,
  mergeCapabilityBlockers,
  normalizeProposalDraft,
  readWireMessageMeta,
  resolveRevisionTargetTaskId,
  toPublicProposal,
  type AppliedReplanState,
  type ChatTurnItem,
  type DraftProposalError,
  type EditableProposalDraft,
  type FocusedReviewTarget,
  type FrozenFounderDeskChatBody,
  type PendingChatSend,
  type PendingUploadItem,
  type TaskNotice,
  type ThreadLoadFailure,
} from './conversation-types';

const RESOURCE_BUSY_MESSAGE = '原请求仍在服务端处理中，请稍候刷新或重试';
const SWITCH_THREAD_ABORT_MESSAGE =
  '切换会话时消息仍在发送，请点击「检查并重试」先核对服务端是否已落库，再决定是否重放原请求。';
const INBOX_DRAFT_FALLBACK_KEY = '__inbox__';
const TASK_REVISION_OPEN_FAILED_MESSAGE =
  '目标任务会话暂时无法打开，修改意见已保留，不会误发到其他会话。';

export interface PendingTaskRevisionDraft {
  readonly taskId: string;
  readonly draftGoal: string;
  readonly loading: boolean;
  readonly errorMessage: string | null;
}

export interface PreservedHomeHandoffAttachment {
  readonly attachmentId: string;
  readonly filename: string;
  readonly mediaKind: MediaAttachmentPublicDto['mediaKind'] | null;
  readonly byteLength: number | null;
}

interface PreservedHomeHandoff {
  readonly storageKey: string;
  readonly handoffId: string | null;
  readonly companyId: string;
  readonly principalId: string;
  readonly threadId: string | null;
  readonly draftGoal: string;
  readonly intensity: ProposalIntensity | null;
  readonly attachmentIds: readonly string[];
}

function toFrozenChatBody(
  body: Readonly<FrozenFounderDeskChatBodyDto>,
): Readonly<FrozenFounderDeskChatBody> {
  return Object.freeze({
    requestId: body.requestId,
    messages: body.messages,
    ...(body.preferredIntensity !== undefined
      ? { preferredIntensity: body.preferredIntensity }
      : {}),
    ...(body.threadId !== undefined ? { threadId: body.threadId } : {}),
    ...(body.attachmentIds !== undefined ? { attachmentIds: body.attachmentIds } : {}),
    ...(body.focusTaskId !== undefined ? { focusTaskId: body.focusTaskId } : {}),
    ...(body.focusStepId !== undefined ? { focusStepId: body.focusStepId } : {}),
    ...(body.answerClarificationId !== undefined
      ? { answerClarificationId: body.answerClarificationId }
      : {}),
  });
}

function buildHomeDraftStorageKey(session: SessionIdentityDto): string {
  return `${ACTIVE_THREAD_STORAGE_PREFIX}home_draft::${session.companyId}::${session.principalId}`;
}

function readHomeDraftPayload(session: SessionIdentityDto): PreservedHomeHandoff | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const storageKey = buildHomeDraftStorageKey(session);
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (raw === null) {
      return null;
    }
    const parsed = JSON.parse(raw) as {
      readonly handoffId?: unknown;
      readonly companyId?: unknown;
      readonly principalId?: unknown;
      readonly threadId?: unknown;
      readonly draftGoal?: unknown;
      readonly intensity?: unknown;
      readonly attachmentIds?: unknown;
    };
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.companyId !== session.companyId ||
      parsed.principalId !== session.principalId ||
      typeof parsed.draftGoal !== 'string'
    ) {
      return null;
    }
    const attachmentIds: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(parsed.attachmentIds)) {
      for (const rawId of parsed.attachmentIds) {
        if (typeof rawId === 'string') {
          const trimmedId = rawId.trim();
          if (trimmedId.length > 0 && !seen.has(trimmedId)) {
            seen.add(trimmedId);
            attachmentIds.push(trimmedId);
          }
        }
      }
    }
    const trimmedDraftGoal = parsed.draftGoal.trim();
    if (trimmedDraftGoal.length === 0 && attachmentIds.length === 0) {
      return null;
    }
    const intensity: ProposalIntensity | null =
      parsed.intensity === 'light' ||
      parsed.intensity === 'standard' ||
      parsed.intensity === 'deep'
        ? parsed.intensity
        : null;
    const threadId =
      typeof parsed.threadId === 'string' && parsed.threadId.trim().length > 0
        ? parsed.threadId.trim()
        : null;
    const handoffId =
      typeof parsed.handoffId === 'string' && parsed.handoffId.trim().length > 0
        ? parsed.handoffId.trim()
        : null;
    return {
      storageKey,
      handoffId,
      companyId: session.companyId,
      principalId: session.principalId,
      threadId,
      draftGoal: trimmedDraftGoal,
      intensity,
      attachmentIds,
    };
  } catch {
    return null;
  }
}

function removeHomeDraftStorageKey(storageKey: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.sessionStorage.removeItem(storageKey);
  } catch {
    // Ignore storage access errors
  }
}

function persistUpdatedHomeDraftAttachments(
  handoff: PreservedHomeHandoff,
  nextAttachmentIds: readonly string[],
): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    const raw = window.sessionStorage.getItem(handoff.storageKey);
    if (raw === null) {
      return;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    window.sessionStorage.setItem(
      handoff.storageKey,
      JSON.stringify({
        ...parsed,
        attachmentIds: [...nextAttachmentIds],
      }),
    );
  } catch {
    // Ignore storage quota/access errors
  }
}

function isResourceBusyError(err: unknown): boolean {
  return err instanceof OpcApiError && (err.status === 429 || err.code === 'RESOURCE_BUSY');
}

function isCompanyStoppedError(err: unknown): boolean {
  return err instanceof OpcApiError && err.code === 'COMPANY_STOPPED';
}

function isConflictCasError(err: unknown): boolean {
  return err instanceof OpcApiError && (err.status === 409 || err.code === 'CONFLICT_CAS');
}

function isPermissionDeniedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 403 ||
      err.status === 404 ||
      err.code === 'FORBIDDEN' ||
      err.code === 'NOT_FOUND_OR_FORBIDDEN' ||
      err.code === 'SEPARATION_OF_DUTIES_VIOLATION')
  );
}

/**
 * Sends a frozen chat payload. Delegates directly to `sendFounderDeskChatApi` when
 * `answerClarificationId` is absent, and preserves `answerClarificationId` verbatim
 * on POST /api/founder-desk/chat when present so retries never drop frozen fields.
 */
async function sendFounderDeskChatExact(
  token: string,
  body: Readonly<FrozenFounderDeskChatBodyDto>,
  signal?: AbortSignal,
): Promise<FounderDeskChatResponseDto> {
  if (body.answerClarificationId === undefined || body.answerClarificationId.trim().length === 0) {
    return await sendFounderDeskChatApi(token, toFrozenChatBody(body), signal);
  }

  const res = await fetch('/api/founder-desk/chat', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    ...(signal !== undefined ? { signal } : {}),
    body: JSON.stringify({
      requestId: body.requestId,
      messages: body.messages,
      ...(body.preferredIntensity !== undefined
        ? { preferredIntensity: body.preferredIntensity }
        : {}),
      ...(body.focusTaskId !== undefined && body.focusTaskId.trim().length > 0
        ? { focusTaskId: body.focusTaskId.trim() }
        : {}),
      ...(body.focusStepId !== undefined && body.focusStepId.trim().length > 0
        ? { focusStepId: body.focusStepId.trim() }
        : {}),
      ...(body.threadId !== undefined && body.threadId.trim().length > 0
        ? { threadId: body.threadId.trim() }
        : {}),
      ...(body.attachmentIds !== undefined && body.attachmentIds.length > 0
        ? { attachmentIds: body.attachmentIds }
        : {}),
      answerClarificationId: body.answerClarificationId.trim(),
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let message = `Request failed (${res.status})`;
    let details: unknown;
    try {
      const parsed = JSON.parse(text) as ApiErrorBody;
      if (parsed.error?.code) {
        code = parsed.error.code;
      }
      if (parsed.error?.message) {
        message = parsed.error.message;
      }
      details = parsed.error?.details;
    } catch {
      // keep fallback error details
    }
    throw new OpcApiError(res.status, code, message, details);
  }

  return JSON.parse(text) as FounderDeskChatResponseDto;
}

function buildBoundedMessages(turns: readonly ChatTurnItem[]): readonly FounderDeskChatMessageDto[] {
  const recentSlice = turns.slice(-20);
  const reversed: FounderDeskChatMessageDto[] = [];
  let totalChars = 0;

  for (let i = recentSlice.length - 1; i >= 0; i -= 1) {
    const turn = recentSlice[i];
    if (turn === undefined) {
      continue;
    }
    const clipped = turn.content.slice(0, 4000);
    if (reversed.length > 0 && totalChars + clipped.length > 24_000) {
      break;
    }
    reversed.push({
      role: turn.role,
      content: clipped,
    });
    totalChars += clipped.length;
  }

  return reversed.reverse();
}

export interface SendChatOptions {
  readonly focusTaskIdOverride?: string;
  readonly answerClarificationId?: string;
  readonly targetThreadOverride?: FounderThreadSummaryDto;
  readonly attachmentIdsOverride?: readonly string[];
  readonly intensityOverride?: 'light' | 'standard' | 'deep';
  readonly homeDraftStorageKeyToConsume?: string;
}

export interface ConversationWorkspaceController {
  // Identity & safety guard
  readonly session: SessionIdentityDto | null;
  readonly canUseDesk: boolean;
  readonly guardState: GuardState;
  readonly guardStale: boolean;
  readonly isGuardActive: boolean;
  readonly guardBlockedReason: string | null;
  readonly refreshCore: (expectedSessionGen?: number) => Promise<void>;

  // Threads & sidebar
  readonly inboxThread: FounderThreadSummaryDto | null;
  readonly activeThread: FounderThreadSummaryDto | null;
  readonly activeThreadTaskStatus: string | null;
  readonly activeThreadTaskBusinessStatus: string | null;
  readonly taskThreads: readonly FounderTaskThreadItemDto[];
  readonly totalTaskThreads: number;
  readonly hasMoreTaskThreads: boolean;
  readonly threadSearchQuery: string;
  readonly loadingThreadList: boolean;
  readonly loadingMoreThreads: boolean;
  readonly threadListError: string | null;
  readonly loadingThread: boolean;
  readonly threadLoadFailure: ThreadLoadFailure | null;
  readonly archivingInbox: boolean;

  // Conversation turns & immutable retry
  readonly chatTurns: readonly ChatTurnItem[];
  readonly threadAttachments: readonly MediaAttachmentPublicDto[];
  readonly sendingChat: boolean;
  readonly retryingPendingId: string | null;
  readonly chatError: string | null;
  readonly activePendingSends: readonly PendingChatSend[];
  readonly activePendingChatSend: PendingChatSend | null;
  readonly pendingSendsByThread: Readonly<Record<string, readonly PendingChatSend[]>>;
  readonly lastAssistantTurnId: string | null;
  readonly isCompletedTaskThread: boolean;

  // Composer & uploads
  readonly composerText: string;
  readonly setComposerText: (next: string) => void;
  readonly preferredIntensity: ProposalIntensity;
  readonly setPreferredIntensity: (next: ProposalIntensity) => void;
  readonly pendingUploads: readonly PendingUploadItem[];
  readonly hasPreservedHomeHandoff: boolean;
  readonly preservedHandoffAttachments: readonly PreservedHomeHandoffAttachment[];
  readonly pendingTaskRevisionDraft: PendingTaskRevisionDraft | null;
  readonly isDragOver: boolean;
  readonly focusedReview: FocusedReviewTarget | null;
  readonly setFocusedReview: (next: FocusedReviewTarget | null) => void;
  readonly hasUploadingAttachments: boolean;
  readonly readyUploadCount: number;
  readonly canSendMessage: boolean;
  readonly proposalCandidateAttachmentIds: readonly string[];

  // Active task & right context rail
  readonly tasks: readonly TaskDto[];
  readonly tasksById: ReadonlyMap<string, TaskDto>;
  readonly activeTaskId: string | null;
  readonly activeTask: TaskDto | null;
  readonly activeDeliverables: TaskDeliverablesUserDto | null;
  readonly loadingActiveDeliverables: boolean;
  readonly activeDeliverablesError: string | null;
  readonly activeTaskApprovals: readonly PendingApprovalDto[];
  readonly allPendingApprovals: readonly PendingApprovalDto[];
  readonly activeTaskNotice: TaskNotice | null;
  readonly activeCancelReceipt: CancelTaskInDeskResponseDto | null;

  // Proposal, replan, verification, approval, clarification, control busy/error states
  readonly confirmingProposalId: string | null;
  readonly draftErrorByProposal: Readonly<Record<string, DraftProposalError>>;
  readonly replanningTurnId: string | null;
  readonly appliedReplanByTurnId: Readonly<Record<string, AppliedReplanState>>;
  readonly replanErrorByTurnId: Readonly<Record<string, string>>;
  readonly staleReplanByTurnId: Readonly<Record<string, boolean>>;
  readonly verifyingStepId: string | null;
  readonly taskActionBusyId: string | null;
  readonly approvingId: string | null;
  readonly approvalFeedback: TaskNotice | null;
  readonly reviewNotesByStepId: Readonly<Record<string, string>>;
  readonly filledFeedbackTurnId: string | null;
  readonly clarificationDraftById: Readonly<Record<string, string>>;
  readonly clarificationAttachReadyById: Readonly<Record<string, boolean>>;
  readonly answeringClarificationId: string | null;
  readonly clarificationErrorById: Readonly<Record<string, string>>;

  // Actions
  readonly handleThreadSearchChange: (q: string) => void;
  readonly reloadThreadList: () => Promise<void>;
  readonly loadMoreThreads: () => Promise<void>;
  readonly selectInboxThread: () => Promise<void>;
  readonly selectThreadById: (threadId: string) => Promise<void>;
  readonly selectTaskThread: (taskId: string, knownThreadId?: string | null) => Promise<void>;
  readonly retryThreadLoad: () => Promise<void>;
  readonly startNewInboxThread: () => Promise<void>;

  readonly sendChat: (rawText: string, options?: SendChatOptions) => Promise<void>;
  readonly retryPendingChatSend: (pending: PendingChatSend) => Promise<void>;
  readonly reconcileAndRetryPendingSend: (pending: PendingChatSend) => Promise<void>;
  readonly discardPendingChatSend: (threadId: string, requestId: string) => void;
  readonly dismissChatError: () => void;
  readonly removePreservedHandoffAttachment: (attachmentId: string) => void;
  readonly discardPreservedHomeHandoff: () => void;
  readonly retryPreservedHomeHandoff: () => void;
  readonly retryPendingTaskRevisionDraft: () => Promise<void>;
  readonly discardPendingTaskRevisionDraft: () => void;

  readonly enqueueFilesForUpload: (files: readonly File[]) => void;
  readonly handleFileInputChange: (e: ChangeEvent<HTMLInputElement>) => void;
  readonly handleRemovePendingUpload: (localId: string) => void;
  readonly handleRetryPendingUpload: (localId: string) => void;
  readonly handleComposerDragEnter: (e: DragEvent<HTMLElement>) => void;
  readonly handleComposerDragOver: (e: DragEvent<HTMLElement>) => void;
  readonly handleComposerDragLeave: (e: DragEvent<HTMLElement>) => void;
  readonly handleComposerDrop: (e: DragEvent<HTMLElement>) => void;
  readonly handleComposerPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;

  readonly updateProposalDraft: (
    turnId: string,
    updater: (current: EditableProposalDraft) => EditableProposalDraft,
  ) => void;
  readonly confirmProposal: (turn: ChatTurnItem) => Promise<void>;
  readonly retryProposalDispatch: (turn: ChatTurnItem) => Promise<void>;
  readonly applyPlanRevision: (turn: ChatTurnItem) => Promise<void>;
  readonly requestFreshRevisionPreview: (turn: ChatTurnItem, targetTaskId: string | null) => void;
  readonly requestAlternativeProposal: (turn: ChatTurnItem) => void;

  readonly startReviewDiscussion: (
    taskId: string,
    taskTitle: string,
    step: TaskDeliverableStepUserDto,
  ) => void;
  readonly fillReviewNotesFromTurn: (
    turn: ChatTurnItem,
    target: { readonly taskId: string; readonly stepId: string },
  ) => void;
  readonly setReviewNoteForStep: (stepId: string, text: string) => void;
  readonly verifyStep: (
    taskId: string,
    step: TaskDeliverableStepUserDto,
    verdict: 'PASS' | 'RETRY' | 'FAIL',
  ) => Promise<void>;
  readonly transitionTask: (
    taskId: string,
    targetStatus: 'READY' | 'COMPLETED' | 'FAILED',
    expectedVersion: number,
  ) => Promise<void>;
  readonly approveAction: (approval: PendingApprovalDto, reviewRef: string) => Promise<void>;
  readonly pauseOrResumeTask: (
    taskId: string,
    action: 'pause' | 'resume',
    expectedVersionOverride?: number,
  ) => Promise<void>;
  readonly cancelTask: (
    taskId: string,
    expectedVersionOverride?: number,
    reasonOverride?: string,
  ) => Promise<void>;
  readonly setClarificationDraft: (clarificationId: string, text: string) => void;
  readonly setClarificationAttachReady: (clarificationId: string, attach: boolean) => void;
  readonly answerClarification: (clarification: OpenClarificationDto) => Promise<void>;

  readonly refreshActiveTaskContext: () => Promise<void>;
  readonly resolveStepDisplayName: (taskId: string | null | undefined, stepKey: string) => string;
  readonly openTaskDetailPage: (taskId: string) => void;
  readonly openApprovalsPage: () => void;
  readonly openTasksPage: () => void;
  readonly getDeliverablesForTask: (taskId: string) => TaskDeliverablesUserDto | undefined;
}

export function useConversationWorkspace(): ConversationWorkspaceController {
  const { token, session, authStatus, sessionGen, handleUnauthorized, getLiveSessionGen } =
    useAuth();
  const {
    overview,
    approvals,
    guardState,
    guardStale,
    refreshCore,
    markGuardStale,
    userDeliverablesByTask,
    taskDetailsByTask,
    taskErrorsByTask,
    revalidatingDeliverablesByTask,
    loadUserDeliverables,
    loadTaskDetailById,
    invalidateTaskCache,
    pendingChatSendsByThread,
    upsertPendingChatSend,
    removePendingChatSend,
    markInFlightChatSendsUnresolved,
  } = useWorkspaceData();
  const { route, navigate, replace } = useRouter();
  const { defaultIntensity } = useWorkspacePrefs();

  const isAuthenticated = authStatus === 'authenticated' && session !== null && token.length > 0;
  const canUseDesk = isAuthenticated && session.canUseFounderDesk;
  const isGuardActive = guardState === 'active' && !guardStale;

  const guardBlockedReason = useMemo<string | null>(() => {
    if (guardState === 'stopped') {
      return '工作空间当前处于紧急暂停状态，仍可浏览历史记录，但暂无法发送指令、启动任务、调整计划或批准操作。';
    }
    if (guardState === 'loading') {
      return '正在同步工作空间运行状态，请稍候…';
    }
    if (guardState === 'error') {
      return '暂时无法确认工作空间安全状态，已锁定变更操作，请刷新后重试。';
    }
    if (guardStale) {
      return '页面刚恢复可见，正在同步最新安全状态…';
    }
    return null;
  }, [guardStale, guardState]);

  const tasks = overview?.tasks ?? [];
  const tasksById = useMemo(() => {
    const map = new Map<string, TaskDto>();
    for (const t of tasks) {
      map.set(t.taskId, t);
    }
    return map;
  }, [tasks]);

  // Threading & conversation state
  const [inboxThread, setInboxThread] = useState<FounderThreadSummaryDto | null>(null);
  const [activeThread, setActiveThread] = useState<FounderThreadSummaryDto | null>(null);
  const [activeThreadTaskStatus, setActiveThreadTaskStatus] = useState<string | null>(null);
  const [activeThreadTaskBusinessStatus, setActiveThreadTaskBusinessStatus] = useState<
    string | null
  >(null);
  const [threadAttachments, setThreadAttachments] = useState<readonly MediaAttachmentPublicDto[]>(
    [],
  );
  const [chatTurns, setChatTurns] = useState<readonly ChatTurnItem[]>([]);
  const [loadingThread, setLoadingThread] = useState<boolean>(false);
  const [threadLoadFailure, setThreadLoadFailure] = useState<ThreadLoadFailure | null>(null);
  const [archivingInbox, setArchivingInbox] = useState<boolean>(false);

  // Thread sidebar pagination & search state
  const [threadSearchQuery, setThreadSearchQuery] = useState<string>('');
  const [taskThreads, setTaskThreads] = useState<readonly FounderTaskThreadItemDto[]>([]);
  const [totalTaskThreads, setTotalTaskThreads] = useState<number>(0);
  const [hasMoreTaskThreads, setHasMoreTaskThreads] = useState<boolean>(false);
  const [loadingThreadList, setLoadingThreadList] = useState<boolean>(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState<boolean>(false);
  const [threadListError, setThreadListError] = useState<string | null>(null);

  // Composer, uploads & immutable PendingChatSend retry state (INV-5 / INV-6)
  const [composerText, setComposerText] = useState<string>('');
  const [preferredIntensity, setPreferredIntensity] = useState<ProposalIntensity>(defaultIntensity);
  const intensityTouchedRef = useRef<boolean>(false);
  const [pendingUploads, setPendingUploads] = useState<readonly PendingUploadItem[]>([]);
  const [preservedHomeHandoff, setPreservedHomeHandoff] = useState<PreservedHomeHandoff | null>(
    null,
  );
  const [pendingTaskRevisionDraft, setPendingTaskRevisionDraft] =
    useState<PendingTaskRevisionDraft | null>(null);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [sendingChat, setSendingChat] = useState<boolean>(false);
  const [retryingPendingId, setRetryingPendingId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);

  // Proposal, replan, review, approval, control & clarification state
  const [confirmingProposalId, setConfirmingProposalId] = useState<string | null>(null);
  const [draftErrorByProposal, setDraftErrorByProposal] = useState<
    Readonly<Record<string, DraftProposalError>>
  >({});
  const [replanningTurnId, setReplanningTurnId] = useState<string | null>(null);
  const [appliedReplanByTurnId, setAppliedReplanByTurnId] = useState<
    Readonly<Record<string, AppliedReplanState>>
  >({});
  const [replanErrorByTurnId, setReplanErrorByTurnId] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [staleReplanByTurnId, setStaleReplanByTurnId] = useState<
    Readonly<Record<string, boolean>>
  >({});

  const [loadingActiveDeliverables, setLoadingActiveDeliverables] = useState<boolean>(false);
  const [taskNoticeByTask, setTaskNoticeByTask] = useState<Readonly<Record<string, TaskNotice>>>(
    {},
  );
  const [cancelReceiptByTask, setCancelReceiptByTask] = useState<
    Readonly<Record<string, CancelTaskInDeskResponseDto>>
  >({});
  const [verifyingStepId, setVerifyingStepId] = useState<string | null>(null);
  const [taskActionBusyId, setTaskActionBusyId] = useState<string | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState<TaskNotice | null>(null);
  const [reviewNotesByStepId, setReviewNotesByStepId] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [focusedReview, setFocusedReview] = useState<FocusedReviewTarget | null>(null);
  const [filledFeedbackTurnId, setFilledFeedbackTurnId] = useState<string | null>(null);
  const [clarificationDraftById, setClarificationDraftById] = useState<
    Readonly<Record<string, string>>
  >({});
  const [clarificationAttachReadyById, setClarificationAttachReadyById] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [answeringClarificationId, setAnsweringClarificationId] = useState<string | null>(null);
  const [clarificationErrorById, setClarificationErrorById] = useState<
    Readonly<Record<string, string>>
  >({});

  // Sync user's default intensity preference unless they explicitly picked one this session
  useEffect(() => {
    if (!intensityTouchedRef.current) {
      setPreferredIntensity(defaultIntensity);
    }
  }, [defaultIntensity]);

  const handleSetPreferredIntensity = useCallback((next: ProposalIntensity) => {
    intensityTouchedRef.current = true;
    setPreferredIntensity(next);
  }, []);

  // Latest-value refs for stable callbacks & race guards
  const isGuardActiveRef = useRef<boolean>(isGuardActive);
  isGuardActiveRef.current = isGuardActive;

  const composerTextRef = useRef<string>(composerText);
  composerTextRef.current = composerText;
  const draftTextByThreadRef = useRef<Map<string, string>>(new Map());

  const pendingSendsByThreadRef = useRef<
    Readonly<Record<string, readonly SessionPendingChatSend[]>>
  >(pendingChatSendsByThread);
  pendingSendsByThreadRef.current = pendingChatSendsByThread;
  const preservedHomeHandoffRef = useRef<PreservedHomeHandoff | null>(null);
  preservedHomeHandoffRef.current = preservedHomeHandoff;
  const pendingTaskRevisionDraftRef = useRef<PendingTaskRevisionDraft | null>(null);
  pendingTaskRevisionDraftRef.current = pendingTaskRevisionDraft;

  const inboxThreadRef = useRef<FounderThreadSummaryDto | null>(inboxThread);
  inboxThreadRef.current = inboxThread;

  const activeThreadRef = useRef<FounderThreadSummaryDto | null>(activeThread);
  activeThreadRef.current = activeThread;

  const activeThreadTaskStatusRef = useRef<string | null>(activeThreadTaskStatus);
  activeThreadTaskStatusRef.current = activeThreadTaskStatus;

  const chatTurnsRef = useRef<readonly ChatTurnItem[]>(chatTurns);
  chatTurnsRef.current = chatTurns;

  const threadAttachmentsRef = useRef<readonly MediaAttachmentPublicDto[]>(threadAttachments);
  threadAttachmentsRef.current = threadAttachments;

  const taskThreadsRef = useRef<readonly FounderTaskThreadItemDto[]>(taskThreads);
  taskThreadsRef.current = taskThreads;

  const threadSearchQueryRef = useRef<string>(threadSearchQuery);
  threadSearchQueryRef.current = threadSearchQuery;

  const pendingUploadsRef = useRef<readonly PendingUploadItem[]>(pendingUploads);
  pendingUploadsRef.current = pendingUploads;

  const focusedReviewRef = useRef<FocusedReviewTarget | null>(focusedReview);
  focusedReviewRef.current = focusedReview;

  const reviewNotesByStepIdRef = useRef<Readonly<Record<string, string>>>(reviewNotesByStepId);
  reviewNotesByStepIdRef.current = reviewNotesByStepId;

  const clarificationDraftByIdRef =
    useRef<Readonly<Record<string, string>>>(clarificationDraftById);
  clarificationDraftByIdRef.current = clarificationDraftById;

  const clarificationAttachReadyByIdRef = useRef<Readonly<Record<string, boolean>>>(
    clarificationAttachReadyById,
  );
  clarificationAttachReadyByIdRef.current = clarificationAttachReadyById;

  const userDeliverablesByTaskRef = useRef(userDeliverablesByTask);
  userDeliverablesByTaskRef.current = userDeliverablesByTask;

  const revalidatingDeliverablesByTaskRef = useRef<Readonly<Record<string, boolean>>>(
    revalidatingDeliverablesByTask,
  );
  revalidatingDeliverablesByTaskRef.current = revalidatingDeliverablesByTask;

  const activeTaskIdRef = useRef<string | null>(null);
  const loadingActiveDeliverablesRef = useRef<boolean>(false);

  const tasksByIdRef = useRef(tasksById);
  tasksByIdRef.current = tasksById;

  // Mount lifetime & operation sequence guards
  const isMountedRef = useRef<boolean>(true);
  const revisionOpSeqRef = useRef<number>(0);
  const activeDeliverablesLoadCountByTaskRef = useRef<Map<string, number>>(new Map());

  // Timers & drag counter
  const filledFeedbackTimerRef = useRef<number | null>(null);
  const searchDebounceTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef<number>(0);
  const consumedDraftGoalRef = useRef<Set<string>>(new Set());
  const hydratedSessionGenRef = useRef<number>(-1);
  const lastHandledRouteKeyRef = useRef<string>('');
  const sendChatRef = useRef<(rawText: string, options?: SendChatOptions) => Promise<void>>(
    async () => undefined,
  );

  // Independent AbortControllers per action domain (NO shared actionAbortRef!)
  const chatAbortRef = useRef<AbortController | null>(null);
  const threadLoadAbortRef = useRef<AbortController | null>(null);
  const threadListAbortRef = useRef<AbortController | null>(null);
  const uploadAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const dispatchAbortRef = useRef<AbortController | null>(null);
  const verifyAbortRef = useRef<AbortController | null>(null);
  const transitionAbortRef = useRef<AbortController | null>(null);
  const approveAbortRef = useRef<AbortController | null>(null);
  const controlAbortRef = useRef<AbortController | null>(null);
  const clarifyAbortRef = useRef<AbortController | null>(null);
  const replanAbortRef = useRef<AbortController | null>(null);

  const threadListReqSeqRef = useRef<number>(0);
  const threadLoadReqSeqRef = useRef<number>(0);

  const clearAllPendingUploads = useCallback((): void => {
    for (const controller of uploadAbortMapRef.current.values()) {
      controller.abort();
    }
    uploadAbortMapRef.current.clear();
    for (const item of pendingUploadsRef.current) {
      if (item.previewUrl !== null) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
    pendingUploadsRef.current = [];
    setPendingUploads([]);
  }, []);

  const abortAllDomainRequests = useCallback((): void => {
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    threadLoadAbortRef.current?.abort();
    threadLoadAbortRef.current = null;
    threadListAbortRef.current?.abort();
    threadListAbortRef.current = null;
    dispatchAbortRef.current?.abort();
    dispatchAbortRef.current = null;
    verifyAbortRef.current?.abort();
    verifyAbortRef.current = null;
    transitionAbortRef.current?.abort();
    transitionAbortRef.current = null;
    approveAbortRef.current?.abort();
    approveAbortRef.current = null;
    controlAbortRef.current?.abort();
    controlAbortRef.current = null;
    clarifyAbortRef.current?.abort();
    clarifyAbortRef.current = null;
    replanAbortRef.current?.abort();
    replanAbortRef.current = null;
    for (const controller of uploadAbortMapRef.current.values()) {
      controller.abort();
    }
    uploadAbortMapRef.current.clear();
  }, []);

  const saveActiveThreadPointer = useCallback(
    (threadId: string, targetSession: SessionIdentityDto | null): void => {
      if (targetSession === null || typeof window === 'undefined') {
        return;
      }
      try {
        window.sessionStorage.setItem(getActiveThreadStorageKey(targetSession), threadId);
      } catch {
        // ignore storage quota errors
      }
    },
    [],
  );

  const setComposerTextForActiveThread = useCallback((next: string): void => {
    composerTextRef.current = next;
    setComposerText(next);
    const activeKey = activeThreadRef.current?.threadId ?? INBOX_DRAFT_FALLBACK_KEY;
    draftTextByThreadRef.current.set(activeKey, next);
  }, []);

  const syncDraftOnThreadTransition = useCallback(
    (
      leavingThread: FounderThreadSummaryDto | null,
      enteringThread: FounderThreadSummaryDto,
    ): void => {
      const isSameThread = leavingThread?.threadId === enteringThread.threadId;
      if (leavingThread !== null && !isSameThread) {
        draftTextByThreadRef.current.set(leavingThread.threadId, composerTextRef.current);
      } else if (leavingThread === null && composerTextRef.current.length > 0) {
        if (!draftTextByThreadRef.current.has(INBOX_DRAFT_FALLBACK_KEY)) {
          draftTextByThreadRef.current.set(INBOX_DRAFT_FALLBACK_KEY, composerTextRef.current);
        }
      }

      if (isSameThread) {
        return;
      }

      if (
        enteringThread.kind === 'inbox' &&
        !draftTextByThreadRef.current.has(enteringThread.threadId) &&
        draftTextByThreadRef.current.has(INBOX_DRAFT_FALLBACK_KEY)
      ) {
        const fallbackDraft = draftTextByThreadRef.current.get(INBOX_DRAFT_FALLBACK_KEY);
        draftTextByThreadRef.current.delete(INBOX_DRAFT_FALLBACK_KEY);
        if (fallbackDraft !== undefined) {
          draftTextByThreadRef.current.set(enteringThread.threadId, fallbackDraft);
        }
      }

      const handoff = preservedHomeHandoffRef.current;
      const handoffMatchesEnteringInbox =
        handoff !== null &&
        enteringThread.kind === 'inbox' &&
        (handoff.threadId === null || handoff.threadId === enteringThread.threadId);

      const restored =
        draftTextByThreadRef.current.get(enteringThread.threadId) ??
        (handoffMatchesEnteringInbox ? handoff.draftGoal : '');

      composerTextRef.current = restored;
      setComposerText(restored);
    },
    [],
  );

  const abortActiveChatForThreadSwitch = useCallback((): void => {
    const reqGen = getLiveSessionGen();
    if (chatAbortRef.current !== null) {
      markInFlightChatSendsUnresolved(reqGen, SWITCH_THREAD_ABORT_MESSAGE);
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
  }, [getLiveSessionGen, markInFlightChatSendsUnresolved]);

  const applySyncedThreadPayload = useCallback(
    (res: ThreadMessagesResponseDto, targetSession: SessionIdentityDto | null): void => {
      const turns = res.messages.map(mapThreadMessageToTurn);
      syncDraftOnThreadTransition(activeThreadRef.current, res.thread);
      activeThreadRef.current = res.thread;
      activeThreadTaskStatusRef.current = res.taskStatus;
      chatTurnsRef.current = turns;
      threadAttachmentsRef.current = res.threadAttachments;

      setActiveThread(res.thread);
      setActiveThreadTaskStatus(res.taskStatus);
      setActiveThreadTaskBusinessStatus(res.taskBusinessStatus);
      setChatTurns(turns);
      setThreadAttachments(res.threadAttachments);

      if (res.thread.kind === 'inbox') {
        inboxThreadRef.current = res.thread;
        setInboxThread(res.thread);
      }
      if (
        focusedReviewRef.current !== null &&
        (res.thread.kind !== 'task' || res.thread.taskId !== focusedReviewRef.current.taskId)
      ) {
        setFocusedReview(null);
      }

      // Automatically prune any PendingChatSend whose requestId already has a COMPLETED assistant row
      const completedAssistantRequestIds = new Set<string>();
      for (const msg of res.messages) {
        if (msg.role === 'assistant') {
          const meta = readWireMessageMeta(msg);
          if (
            meta.requestId !== undefined &&
            (meta.turnState === undefined || meta.turnState === 'COMPLETED')
          ) {
            completedAssistantRequestIds.add(meta.requestId);
          }
        }
      }
      if (completedAssistantRequestIds.size > 0) {
        const syncedThreadId = res.thread.threadId;
        const existingList = pendingSendsByThreadRef.current[syncedThreadId];
        if (existingList !== undefined) {
          for (const item of existingList) {
            if (completedAssistantRequestIds.has(item.requestId)) {
              removePendingChatSend(syncedThreadId, item.requestId);
            }
          }
        }
      }

      saveActiveThreadPointer(res.thread.threadId, targetSession);
    },
    [removePendingChatSend, saveActiveThreadPointer, syncDraftOnThreadTransition],
  );

  const loadThreadList = useCallback(
    async (
      query: string,
      offset: number,
      append: boolean,
    ): Promise<{
      readonly inboxThread: FounderThreadSummaryDto;
      readonly taskThreads: readonly FounderTaskThreadItemDto[];
    } | null> => {
      const reqGen = getLiveSessionGen();
      if (!canUseDesk || token.trim().length === 0) {
        return null;
      }
      const seq = ++threadListReqSeqRef.current;
      threadListAbortRef.current?.abort();
      const controller = new AbortController();
      threadListAbortRef.current = controller;

      if (append) {
        setLoadingMoreThreads(true);
      } else {
        setLoadingThreadList(true);
      }
      setThreadListError(null);

      try {
        const res = await listFounderThreadsApi(token, {
          ...(query.trim().length > 0 ? { q: query.trim() } : {}),
          limit: THREAD_PAGE_SIZE,
          offset,
          signal: controller.signal,
        });
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadListReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }
        inboxThreadRef.current = res.inboxThread;
        setInboxThread(res.inboxThread);
        setTotalTaskThreads(res.totalTasks);
        setHasMoreTaskThreads(res.hasMore);
        setTaskThreads((prev) => {
          if (!append) {
            taskThreadsRef.current = res.taskThreads;
            return res.taskThreads;
          }
          const seen = new Set(prev.map((item) => item.taskId));
          const merged = [...prev];
          for (const item of res.taskThreads) {
            if (!seen.has(item.taskId)) {
              seen.add(item.taskId);
              merged.push(item);
            }
          }
          taskThreadsRef.current = merged;
          return merged;
        });
        return { inboxThread: res.inboxThread, taskThreads: res.taskThreads };
      } catch (err: unknown) {
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadListReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortError(err)
        ) {
          return null;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return null;
        }
        setThreadListError(formatUserFacingError(err));
        return null;
      } finally {
        if (threadListAbortRef.current === controller) {
          threadListAbortRef.current = null;
        }
        if (
          isMountedRef.current &&
          reqGen === getLiveSessionGen() &&
          seq === threadListReqSeqRef.current
        ) {
          setLoadingThreadList(false);
          setLoadingMoreThreads(false);
        }
      }
    },
    [canUseDesk, getLiveSessionGen, handleUnauthorized, token],
  );

  const openThreadById = useCallback(
    async (
      threadId: string,
      options?: {
        readonly silent?: boolean;
        readonly preserveUploads?: boolean;
        readonly syncUrl?: 'push' | 'replace' | 'none';
      },
    ): Promise<FounderThreadSummaryDto | null> => {
      const reqGen = getLiveSessionGen();
      if (!canUseDesk || session === null || token.trim().length === 0) {
        return null;
      }

      const isDifferentThread = activeThreadRef.current?.threadId !== threadId;
      const seq = ++threadLoadReqSeqRef.current;
      threadLoadAbortRef.current?.abort();
      const controller = new AbortController();
      threadLoadAbortRef.current = controller;

      if (isDifferentThread) {
        abortActiveChatForThreadSwitch();
        setSendingChat(false);
        setRetryingPendingId(null);
        setChatError(null);
        setDraftErrorByProposal({});
        if (!options?.preserveUploads) {
          clearAllPendingUploads();
        }
      }

      if (!options?.silent) {
        setLoadingThread(true);
      }
      setThreadLoadFailure(null);

      try {
        const res = await fetchThreadMessagesApi(token, threadId, controller.signal);
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }
        applySyncedThreadPayload(res, session);

        if (options?.syncUrl === 'push') {
          navigate({
            space: 'workspace',
            page: 'conversations',
            threadId: res.thread.threadId,
          });
        } else if (options?.syncUrl === 'replace') {
          replace({
            space: 'workspace',
            page: 'conversations',
            threadId: res.thread.threadId,
          });
        }
        return res.thread;
      } catch (err: unknown) {
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortError(err)
        ) {
          return null;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return null;
        }
        setThreadLoadFailure({
          target: { kind: 'thread', threadId },
          message: formatUserFacingError(err),
        });
        return null;
      } finally {
        if (threadLoadAbortRef.current === controller) {
          threadLoadAbortRef.current = null;
        }
        if (
          isMountedRef.current &&
          reqGen === getLiveSessionGen() &&
          seq === threadLoadReqSeqRef.current
        ) {
          setLoadingThread(false);
        }
      }
    },
    [
      abortActiveChatForThreadSwitch,
      applySyncedThreadPayload,
      canUseDesk,
      clearAllPendingUploads,
      getLiveSessionGen,
      handleUnauthorized,
      navigate,
      replace,
      session,
      token,
    ],
  );

  const openTaskThread = useCallback(
    async (
      taskId: string,
      knownThreadId?: string | null,
      options?: {
        readonly forceReload?: boolean;
        readonly syncUrl?: 'push' | 'replace' | 'none';
      },
    ): Promise<FounderThreadSummaryDto | null> => {
      const reqGen = getLiveSessionGen();
      if (!canUseDesk || session === null || token.trim().length === 0) {
        return null;
      }

      if (
        !options?.forceReload &&
        activeThreadRef.current?.kind === 'task' &&
        activeThreadRef.current.taskId === taskId
      ) {
        if (options?.syncUrl === 'replace') {
          replace({
            space: 'workspace',
            page: 'conversations',
            threadId: activeThreadRef.current.threadId,
          });
        }
        return activeThreadRef.current;
      }

      const cachedThreadId =
        knownThreadId ??
        taskThreadsRef.current.find((item) => item.taskId === taskId)?.threadId ??
        null;

      if (cachedThreadId !== null && cachedThreadId.trim().length > 0) {
        const opened = await openThreadById(cachedThreadId, {
          ...(options?.syncUrl !== undefined ? { syncUrl: options.syncUrl } : {}),
        });
        return opened;
      }

      const seq = ++threadLoadReqSeqRef.current;
      threadLoadAbortRef.current?.abort();
      const controller = new AbortController();
      threadLoadAbortRef.current = controller;

      abortActiveChatForThreadSwitch();
      setSendingChat(false);
      setRetryingPendingId(null);
      setChatError(null);
      setThreadLoadFailure(null);
      setLoadingThread(true);
      clearAllPendingUploads();

      try {
        const created = await createOrOpenFounderThreadApi(
          token,
          { kind: 'task', taskId },
          controller.signal,
        );
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }
        const alreadyListed = taskThreadsRef.current.some((item) => item.taskId === taskId);
        if (alreadyListed) {
          setTaskThreads((prev) =>
            prev.map((item) =>
              item.taskId === taskId ? { ...item, threadId: created.threadId } : item,
            ),
          );
        } else {
          void loadThreadList(threadSearchQueryRef.current, 0, false);
        }
        return await openThreadById(created.threadId, {
          ...(options?.syncUrl !== undefined ? { syncUrl: options.syncUrl } : {}),
        });
      } catch (err: unknown) {
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortError(err)
        ) {
          return null;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return null;
        }
        // Preserve the exact failed taskId so retryThreadLoad() retries THIS task!
        setThreadLoadFailure({
          target: {
            kind: 'task',
            taskId,
            ...(knownThreadId !== undefined ? { knownThreadId } : {}),
          },
          message: formatUserFacingError(err),
        });
        setLoadingThread(false);
        return null;
      }
    },
    [
      abortActiveChatForThreadSwitch,
      canUseDesk,
      clearAllPendingUploads,
      getLiveSessionGen,
      handleUnauthorized,
      loadThreadList,
      openThreadById,
      replace,
      session,
      token,
    ],
  );

  const openInboxThread = useCallback(
    async (options?: {
      readonly syncUrl?: 'push' | 'replace' | 'none';
    }): Promise<FounderThreadSummaryDto | null> => {
      const existingInbox = inboxThreadRef.current;
      if (existingInbox !== null) {
        if (activeThreadRef.current?.threadId === existingInbox.threadId) {
          if (options?.syncUrl === 'replace') {
            replace({
              space: 'workspace',
              page: 'conversations',
              threadId: existingInbox.threadId,
            });
          }
          return existingInbox;
        }
        return await openThreadById(existingInbox.threadId, {
          ...(options?.syncUrl !== undefined ? { syncUrl: options.syncUrl } : {}),
        });
      }

      const reqGen = getLiveSessionGen();
      if (!canUseDesk || session === null || token.trim().length === 0) {
        return null;
      }

      const seq = ++threadLoadReqSeqRef.current;
      threadLoadAbortRef.current?.abort();
      const controller = new AbortController();
      threadLoadAbortRef.current = controller;

      setLoadingThread(true);
      setThreadLoadFailure(null);

      try {
        const thread = await createOrOpenFounderThreadApi(
          token,
          { kind: 'inbox' },
          controller.signal,
        );
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }
        inboxThreadRef.current = thread;
        setInboxThread(thread);
        return await openThreadById(thread.threadId, {
          ...(options?.syncUrl !== undefined ? { syncUrl: options.syncUrl } : {}),
        });
      } catch (err: unknown) {
        if (
          !isMountedRef.current ||
          reqGen !== getLiveSessionGen() ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortError(err)
        ) {
          return null;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return null;
        }
        setThreadLoadFailure({
          target: { kind: 'inbox' },
          message: formatUserFacingError(err),
        });
        setLoadingThread(false);
        return null;
      }
    },
    [canUseDesk, getLiveSessionGen, handleUnauthorized, openThreadById, replace, session, token],
  );

  const retryPendingTaskRevisionDraft = useCallback(async (): Promise<void> => {
    const currentDraft = pendingTaskRevisionDraftRef.current;
    if (currentDraft === null || currentDraft.loading) {
      return;
    }
    const reqGen = getLiveSessionGen();
    const opSeq = ++revisionOpSeqRef.current;
    const loadingDraft: PendingTaskRevisionDraft = {
      ...currentDraft,
      loading: true,
      errorMessage: null,
    };
    pendingTaskRevisionDraftRef.current = loadingDraft;
    setPendingTaskRevisionDraft(loadingDraft);

    const opened = await openTaskThread(currentDraft.taskId, null, {
      forceReload: true,
      syncUrl: 'none',
    });
    if (
      !isMountedRef.current ||
      reqGen !== getLiveSessionGen() ||
      opSeq !== revisionOpSeqRef.current
    ) {
      return;
    }
    const latestDraft = pendingTaskRevisionDraftRef.current;
    if (
      latestDraft === null ||
      latestDraft.taskId !== currentDraft.taskId ||
      latestDraft.draftGoal !== currentDraft.draftGoal
    ) {
      return;
    }

    if (opened !== null) {
      draftTextByThreadRef.current.set(opened.threadId, currentDraft.draftGoal);
      if (activeThreadRef.current?.threadId === opened.threadId) {
        composerTextRef.current = currentDraft.draftGoal;
        setComposerText(currentDraft.draftGoal);
      }
      pendingTaskRevisionDraftRef.current = null;
      setPendingTaskRevisionDraft(null);
      lastHandledRouteKeyRef.current = `${reqGen}|${opened.threadId}||`;
      replace({
        space: 'workspace',
        page: 'conversations',
        threadId: opened.threadId,
      });
    } else {
      const failedDraft: PendingTaskRevisionDraft = {
        taskId: currentDraft.taskId,
        draftGoal: currentDraft.draftGoal,
        loading: false,
        errorMessage: TASK_REVISION_OPEN_FAILED_MESSAGE,
      };
      pendingTaskRevisionDraftRef.current = failedDraft;
      setPendingTaskRevisionDraft(failedDraft);
    }
  }, [getLiveSessionGen, openTaskThread, replace]);

  const discardPendingTaskRevisionDraft = useCallback((): void => {
    revisionOpSeqRef.current += 1;
    pendingTaskRevisionDraftRef.current = null;
    setPendingTaskRevisionDraft(null);
  }, []);

  const retryThreadLoad = useCallback(async (): Promise<void> => {
    const failure = threadLoadFailure;
    if (failure === null) {
      if (activeThreadRef.current !== null) {
        await openThreadById(activeThreadRef.current.threadId);
      } else {
        await openInboxThread();
      }
      return;
    }

    switch (failure.target.kind) {
      case 'task':
        if (
          pendingTaskRevisionDraftRef.current !== null &&
          pendingTaskRevisionDraftRef.current.taskId === failure.target.taskId
        ) {
          await retryPendingTaskRevisionDraft();
        } else {
          await openTaskThread(failure.target.taskId, failure.target.knownThreadId, {
            forceReload: true,
            syncUrl: 'replace',
          });
        }
        break;
      case 'thread':
        await openThreadById(failure.target.threadId);
        break;
      case 'inbox':
        await openInboxThread({ syncUrl: 'replace' });
        break;
    }
  }, [
    openInboxThread,
    openTaskThread,
    openThreadById,
    retryPendingTaskRevisionDraft,
    threadLoadFailure,
  ]);

  const ensureActiveThreadForAction = useCallback(async (): Promise<FounderThreadSummaryDto | null> => {
    if (activeThreadRef.current !== null) {
      return activeThreadRef.current;
    }
    if (inboxThreadRef.current !== null) {
      syncDraftOnThreadTransition(activeThreadRef.current, inboxThreadRef.current);
      activeThreadRef.current = inboxThreadRef.current;
      setActiveThread(inboxThreadRef.current);
      return inboxThreadRef.current;
    }
    if (!canUseDesk || session === null || token.trim().length === 0) {
      return null;
    }
    const reqGen = getLiveSessionGen();
    const created = await createOrOpenFounderThreadApi(token, { kind: 'inbox' });
    if (!isMountedRef.current || getLiveSessionGen() !== reqGen) {
      return null;
    }
    inboxThreadRef.current = created;
    syncDraftOnThreadTransition(activeThreadRef.current, created);
    activeThreadRef.current = created;
    setInboxThread(created);
    setActiveThread(created);
    saveActiveThreadPointer(created.threadId, session);
    return created;
  }, [canUseDesk, getLiveSessionGen, saveActiveThreadPointer, session, syncDraftOnThreadTransition, token]);

  // Track component mount lifetime so unmounted async continuations cannot mutate state or navigate
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Reset all conversation workspace state atomically whenever sessionGen changes
  useEffect(() => {
    abortAllDomainRequests();
    clearAllPendingUploads();
    threadListReqSeqRef.current += 1;
    threadLoadReqSeqRef.current += 1;
    revisionOpSeqRef.current += 1;
    activeDeliverablesLoadCountByTaskRef.current.clear();
    dragDepthRef.current = 0;
    hydratedSessionGenRef.current = -1;
    lastHandledRouteKeyRef.current = '';
    consumedDraftGoalRef.current.clear();
    draftTextByThreadRef.current.clear();

    setInboxThread(null);
    inboxThreadRef.current = null;
    setActiveThread(null);
    activeThreadRef.current = null;
    activeTaskIdRef.current = null;
    setActiveThreadTaskStatus(null);
    activeThreadTaskStatusRef.current = null;
    setActiveThreadTaskBusinessStatus(null);
    setThreadAttachments([]);
    threadAttachmentsRef.current = [];
    setChatTurns([]);
    chatTurnsRef.current = [];
    setLoadingThread(false);
    setThreadLoadFailure(null);
    setArchivingInbox(false);
    setThreadSearchQuery('');
    threadSearchQueryRef.current = '';
    setTaskThreads([]);
    taskThreadsRef.current = [];
    setTotalTaskThreads(0);
    setHasMoreTaskThreads(false);
    setLoadingThreadList(false);
    setLoadingMoreThreads(false);
    setThreadListError(null);
    composerTextRef.current = '';
    setComposerText('');
    setPreservedHomeHandoff(null);
    preservedHomeHandoffRef.current = null;
    setPendingTaskRevisionDraft(null);
    pendingTaskRevisionDraftRef.current = null;
    setIsDragOver(false);
    setSendingChat(false);
    setRetryingPendingId(null);
    setChatError(null);
    setConfirmingProposalId(null);
    setDraftErrorByProposal({});
    setReplanningTurnId(null);
    setAppliedReplanByTurnId({});
    setReplanErrorByTurnId({});
    setStaleReplanByTurnId({});
    loadingActiveDeliverablesRef.current = false;
    setLoadingActiveDeliverables(false);
    setTaskNoticeByTask({});
    setCancelReceiptByTask({});
    setVerifyingStepId(null);
    setTaskActionBusyId(null);
    setApprovingId(null);
    setApprovalFeedback(null);
    setReviewNotesByStepId({});
    setFocusedReview(null);
    setFilledFeedbackTurnId(null);
    setClarificationDraftById({});
    setClarificationAttachReadyById({});
    setAnsweringClarificationId(null);
    setClarificationErrorById({});

    if (filledFeedbackTimerRef.current !== null) {
      window.clearTimeout(filledFeedbackTimerRef.current);
      filledFeedbackTimerRef.current = null;
    }
    if (searchDebounceTimerRef.current !== null) {
      window.clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }

    return () => {
      revisionOpSeqRef.current += 1;
      markInFlightChatSendsUnresolved(sessionGen, SWITCH_THREAD_ABORT_MESSAGE);
      abortAllDomainRequests();
      clearAllPendingUploads();
      if (filledFeedbackTimerRef.current !== null) {
        window.clearTimeout(filledFeedbackTimerRef.current);
        filledFeedbackTimerRef.current = null;
      }
      if (searchDebounceTimerRef.current !== null) {
        window.clearTimeout(searchDebounceTimerRef.current);
        searchDebounceTimerRef.current = null;
      }
    };
  }, [
    abortAllDomainRequests,
    clearAllPendingUploads,
    markInFlightChatSendsUnresolved,
    sessionGen,
  ]);

  // Apply chat response & reconcile message/proposal IDs cleanly
  const applyChatResponseToThread = useCallback(
    async (params: {
      readonly reqGen: number;
      readonly controller: AbortController;
      readonly res: FounderDeskChatResponseDto;
      readonly targetThreadId: string;
      readonly optimisticUserTurnId: string;
      readonly requestId: string;
      readonly focusInfo: {
        readonly focusTaskId?: string;
        readonly focusStepId?: string;
        readonly focusStepTitle?: string;
      };
    }): Promise<void> => {
      const { reqGen, controller, res, targetThreadId, optimisticUserTurnId, requestId, focusInfo } =
        params;

      const effectiveThreadId = res.threadId ?? targetThreadId;
      const rawProposal = res.publicProposal ?? res.proposal;
      const publicProposal =
        rawProposal !== null && rawProposal !== undefined ? toPublicProposal(rawProposal) : null;
      let resolvedAssistantId = res.assistantMessageId ?? newIdempotencyKey();
      let resolvedProposalId =
        res.proposalId ?? (publicProposal !== null ? newIdempotencyKey() : undefined);
      let resolvedDispatch: PublicDispatchSnapshotDto | undefined;
      let resolvedCanDispatch: boolean | undefined =
        res.canDispatch === false ||
        res.publicProposal?.canDispatch === false ||
        res.proposal?.canDispatch === false
          ? false
          : (res.publicProposal?.canDispatch ?? res.proposal?.canDispatch ?? res.canDispatch);
      let resolvedCapabilityBlockers = mergeCapabilityBlockers(
        res.capabilityBlockers,
        res.publicProposal?.capabilityBlockers,
        res.proposal?.capabilityBlockers,
      );

      // Sync authoritative proposalId / messageId if server omitted proposalId on chat payload
      if (publicProposal !== null && res.proposalId === undefined) {
        try {
          const synced = await fetchThreadMessagesApi(token, effectiveThreadId, controller.signal);
          if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
            return;
          }
          const matchedMsg =
            (res.assistantMessageId !== undefined
              ? synced.messages.find((m) => m.messageId === res.assistantMessageId)
              : undefined) ??
            [...synced.messages].reverse().find((m) => m.role === 'assistant');
          if (matchedMsg !== undefined) {
            resolvedAssistantId = matchedMsg.messageId;
            if (matchedMsg.proposalId !== undefined) {
              resolvedProposalId = matchedMsg.proposalId;
            }
            if (matchedMsg.dispatch !== undefined) {
              resolvedDispatch = matchedMsg.dispatch;
            }
            if (matchedMsg.canDispatch === false || matchedMsg.proposal?.canDispatch === false) {
              resolvedCanDispatch = false;
            } else if (resolvedCanDispatch === undefined) {
              resolvedCanDispatch = matchedMsg.proposal?.canDispatch ?? matchedMsg.canDispatch;
            }
            resolvedCapabilityBlockers = mergeCapabilityBlockers(
              resolvedCapabilityBlockers,
              matchedMsg.capabilityBlockers,
              matchedMsg.proposal?.capabilityBlockers,
            );
          }
          if (activeThreadRef.current?.threadId === effectiveThreadId) {
            threadAttachmentsRef.current = synced.threadAttachments;
            setThreadAttachments(synced.threadAttachments);
          }
        } catch {
          // keep local fallback identifiers if silent sync fails
        }
      }

      if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
        return;
      }

      const draft = publicProposal !== null ? buildDraftFromProposal(publicProposal) : undefined;
      const assistantTurn: ChatTurnItem = {
        id: resolvedAssistantId,
        role: 'assistant',
        content: res.reply,
        createdAtIso: new Date().toISOString(),
        requestId,
        turnState: 'COMPLETED',
        mode: res.mode,
        ...(res.followUpQuestions.length > 0
          ? { followUpQuestions: [...res.followUpQuestions] }
          : {}),
        ...(resolvedProposalId !== undefined ? { proposalId: resolvedProposalId } : {}),
        ...(draft !== undefined ? { draft } : {}),
        ...(resolvedDispatch !== undefined ? { dispatch: resolvedDispatch } : {}),
        ...(res.referencedTasks.length > 0 ? { referencedTasks: [...res.referencedTasks] } : {}),
        ...(res.degraded ? { degraded: true } : {}),
        ...(focusInfo.focusTaskId !== undefined ? { focusTaskId: focusInfo.focusTaskId } : {}),
        ...(focusInfo.focusStepId !== undefined ? { focusStepId: focusInfo.focusStepId } : {}),
        ...(focusInfo.focusStepTitle !== undefined
          ? { focusStepTitle: focusInfo.focusStepTitle }
          : {}),
        ...(res.planRevision !== undefined && res.planRevision !== null
          ? { planRevision: res.planRevision }
          : {}),
        ...(resolvedCanDispatch !== undefined ? { canDispatch: resolvedCanDispatch } : {}),
        ...(resolvedCapabilityBlockers.length > 0
          ? { capabilityBlockers: resolvedCapabilityBlockers }
          : {}),
        ...(res.taskControlSuggestion !== undefined && res.taskControlSuggestion !== null
          ? { taskControlSuggestion: res.taskControlSuggestion }
          : {}),
        ...(res.clarificationAnsweredId !== undefined && res.clarificationAnsweredId !== null
          ? { clarificationAnsweredId: res.clarificationAnsweredId }
          : {}),
        attachments: [],
      };

      if (activeThreadRef.current?.threadId === effectiveThreadId) {
        const hasOptimistic = chatTurnsRef.current.some((t) => t.id === optimisticUserTurnId);
        const nextTurns = (
          hasOptimistic
            ? chatTurnsRef.current.map((turn) =>
                turn.id === optimisticUserTurnId
                  ? {
                      ...turn,
                      id: res.userMessageId ?? turn.id,
                      turnState: 'COMPLETED' as const,
                      optimisticPending: false,
                      attachments:
                        res.userAttachments !== undefined
                          ? [...res.userAttachments]
                          : turn.attachments,
                    }
                  : turn,
              )
            : chatTurnsRef.current
        ).concat(assistantTurn);

        chatTurnsRef.current = nextTurns;
        setChatTurns(nextTurns);

        if (res.userAttachments !== undefined && res.userAttachments.length > 0) {
          setThreadAttachments((prev) => {
            const merged = mergeAttachmentsUnique(prev, res.userAttachments ?? []);
            threadAttachmentsRef.current = merged;
            return merged;
          });
        }
      }

      if (
        res.mode === 'clarification_answered' ||
        (res.clarificationAnsweredId !== undefined && res.clarificationAnsweredId !== null)
      ) {
        const refreshTaskId =
          activeThreadRef.current?.kind === 'task' ? activeThreadRef.current.taskId : null;
        if (refreshTaskId !== null) {
          invalidateTaskCache(refreshTaskId);
          void loadUserDeliverables(refreshTaskId, { force: true }).catch(() => undefined);
        }
        void refreshCore(reqGen);
      }

      void loadThreadList(threadSearchQueryRef.current, 0, false);
    },
    [
      getLiveSessionGen,
      invalidateTaskCache,
      loadThreadList,
      loadUserDeliverables,
      refreshCore,
      token,
    ],
  );

  const sendChat = useCallback(
    async (rawText: string, options?: SendChatOptions): Promise<void> => {
      const trimmed = rawText.trim();
      const hasUploading = pendingUploadsRef.current.some((item) => item.status === 'uploading');
      const readyUploadItems = pendingUploadsRef.current.filter(
        (item) => item.status === 'ready' && item.attachment !== null,
      );
      const readyAttachments = readyUploadItems
        .map((item) => item.attachment)
        .filter((att): att is MediaAttachmentPublicDto => att !== null);

      const currentHandoff = preservedHomeHandoffRef.current;
      const preCheckHandoffApplies =
        currentHandoff !== null &&
        options?.attachmentIdsOverride === undefined &&
        (options?.targetThreadOverride !== undefined
          ? options.targetThreadOverride.kind === 'inbox' &&
            (currentHandoff.threadId === null ||
              currentHandoff.threadId === options.targetThreadOverride.threadId)
          : activeThreadRef.current === null ||
            (activeThreadRef.current.kind === 'inbox' &&
              (currentHandoff.threadId === null ||
                currentHandoff.threadId === activeThreadRef.current.threadId)));
      const preCheckAttachmentCount =
        options?.attachmentIdsOverride !== undefined
          ? options.attachmentIdsOverride.length
          : readyAttachments.length + (preCheckHandoffApplies ? currentHandoff.attachmentIds.length : 0);

      if (
        !canUseDesk ||
        !isGuardActive ||
        session === null ||
        sendingChat ||
        retryingPendingId !== null ||
        hasUploading ||
        (trimmed.length === 0 && preCheckAttachmentCount === 0)
      ) {
        return;
      }

      const reqGen = getLiveSessionGen();
      const effectiveContent = trimmed.length > 0 ? trimmed : '已上传附件，请查看并协助处理。';

      setChatError(null);
      setSendingChat(true);

      let targetThread: FounderThreadSummaryDto | null = options?.targetThreadOverride ?? null;
      if (targetThread === null) {
        try {
          targetThread = await ensureActiveThreadForAction();
        } catch (err: unknown) {
          if (reqGen !== getLiveSessionGen()) {
            return;
          }
          if (isAbortError(err)) {
            setSendingChat(false);
            return;
          }
          if (isUnauthorizedApiError(err)) {
            handleUnauthorized(undefined, reqGen);
            return;
          }
          if (isCompanyStoppedError(err) || isConflictCasError(err)) {
            markGuardStale(reqGen);
          }
          setSendingChat(false);
          setChatError(formatUserFacingError(err));
          return;
        }
      }

      if (targetThread === null || reqGen !== getLiveSessionGen()) {
        setSendingChat(false);
        return;
      }

      const targetThreadId = targetThread.threadId;
      const handoffAppliesToTarget =
        currentHandoff !== null &&
        targetThread.kind === 'inbox' &&
        (currentHandoff.threadId === null || currentHandoff.threadId === targetThreadId);

      const attachmentIds: string[] = [];
      const seenAttachmentIds = new Set<string>();
      const pushAttachmentId = (id: string): void => {
        const trimmedId = id.trim();
        if (trimmedId.length > 0 && !seenAttachmentIds.has(trimmedId)) {
          seenAttachmentIds.add(trimmedId);
          attachmentIds.push(trimmedId);
        }
      };

      if (options?.attachmentIdsOverride !== undefined && options.attachmentIdsOverride.length > 0) {
        for (const id of options.attachmentIdsOverride) {
          pushAttachmentId(id);
        }
      } else {
        if (handoffAppliesToTarget && currentHandoff !== null) {
          for (const id of currentHandoff.attachmentIds) {
            pushAttachmentId(id);
          }
        }
        for (const att of readyAttachments) {
          pushAttachmentId(att.attachmentId);
        }
      }

      if (trimmed.length === 0 && attachmentIds.length === 0) {
        setSendingChat(false);
        return;
      }

      const attachmentDtoById = new Map<string, MediaAttachmentPublicDto>();
      for (const att of threadAttachmentsRef.current) {
        attachmentDtoById.set(att.attachmentId, att);
      }
      for (const att of readyAttachments) {
        attachmentDtoById.set(att.attachmentId, att);
      }
      const optimisticAttachments: MediaAttachmentPublicDto[] = [];
      for (const id of attachmentIds) {
        const found = attachmentDtoById.get(id);
        if (found !== undefined) {
          optimisticAttachments.push(found);
        }
      }

      const requestId = newIdempotencyKey();
      const optimisticUserTurnId = newIdempotencyKey();
      const createdAtIso = new Date().toISOString();

      const userTurn: ChatTurnItem = {
        id: optimisticUserTurnId,
        role: 'user',
        content: effectiveContent,
        createdAtIso,
        requestId,
        attachments: optimisticAttachments,
        optimisticPending: true,
      };

      const updatedTurns = [...chatTurnsRef.current, userTurn];
      const boundedMessages = buildBoundedMessages(updatedTurns);
      const activeFocus = focusedReviewRef.current;
      const resolvedFocusTaskId =
        activeFocus !== null
          ? activeFocus.taskId
          : options?.focusTaskIdOverride !== undefined &&
              options.focusTaskIdOverride.trim().length > 0
            ? options.focusTaskIdOverride.trim()
            : targetThread.kind === 'task' && targetThread.taskId !== null
              ? targetThread.taskId
              : undefined;
      const resolvedFocusStepId = activeFocus !== null ? activeFocus.stepId : undefined;
      const resolvedFocusStepTitle = activeFocus !== null ? activeFocus.stepTitle : undefined;
      const trimmedClarificationId =
        options?.answerClarificationId !== undefined &&
        options.answerClarificationId.trim().length > 0
          ? options.answerClarificationId.trim()
          : undefined;
      const effectiveIntensity = options?.intensityOverride ?? preferredIntensity;

      // Freeze exact outgoing payload & transaction identity (INV-5 / INV-6)
      const frozenBody: Readonly<FrozenFounderDeskChatBodyDto> = Object.freeze({
        requestId,
        messages: Object.freeze(boundedMessages.map((m) => Object.freeze({ ...m }))),
        preferredIntensity: effectiveIntensity,
        threadId: targetThreadId,
        ...(attachmentIds.length > 0 ? { attachmentIds: Object.freeze([...attachmentIds]) } : {}),
        ...(resolvedFocusTaskId !== undefined ? { focusTaskId: resolvedFocusTaskId } : {}),
        ...(resolvedFocusStepId !== undefined ? { focusStepId: resolvedFocusStepId } : {}),
        ...(trimmedClarificationId !== undefined
          ? { answerClarificationId: trimmedClarificationId }
          : {}),
      });

      const pendingRecord: SessionPendingChatSend = {
        sessionGen: reqGen,
        companyId: session.companyId,
        principalId: session.principalId,
        threadId: targetThreadId,
        requestId,
        optimisticTurnId: optimisticUserTurnId,
        body: frozenBody,
        draftText: effectiveContent,
        message: effectiveContent,
        attachmentIds: Object.freeze([...attachmentIds]),
        ...(resolvedFocusTaskId !== undefined ? { focusTaskId: resolvedFocusTaskId } : {}),
        ...(trimmedClarificationId !== undefined
          ? { clarificationId: trimmedClarificationId }
          : {}),
        intensity: effectiveIntensity,
        status: 'in_flight',
        createdAtIso,
        errorMessage: '',
        serverProcessing: false,
      };

      // CRITICAL ordering: record PendingChatSend BEFORE clearing composer/chips/home_draft & BEFORE POST
      upsertPendingChatSend(pendingRecord);

      if (options?.homeDraftStorageKeyToConsume !== undefined) {
        removeHomeDraftStorageKey(options.homeDraftStorageKeyToConsume);
        if (preservedHomeHandoffRef.current?.storageKey === options.homeDraftStorageKeyToConsume) {
          preservedHomeHandoffRef.current = null;
          setPreservedHomeHandoff(null);
        }
      } else if (handoffAppliesToTarget && currentHandoff !== null) {
        removeHomeDraftStorageKey(currentHandoff.storageKey);
        preservedHomeHandoffRef.current = null;
        setPreservedHomeHandoff(null);
      }

      chatTurnsRef.current = updatedTurns;
      setChatTurns(updatedTurns);
      draftTextByThreadRef.current.delete(targetThreadId);
      if (targetThread.kind === 'inbox') {
        draftTextByThreadRef.current.delete(INBOX_DRAFT_FALLBACK_KEY);
      }
      if (activeThreadRef.current === null || activeThreadRef.current.threadId === targetThreadId) {
        composerTextRef.current = '';
        setComposerText('');
      }

      // Clear ready upload chips and revoke local preview URLs
      if (readyUploadItems.length > 0) {
        const sentLocalIds = new Set(readyUploadItems.map((item) => item.localId));
        for (const item of readyUploadItems) {
          if (item.previewUrl !== null) {
            URL.revokeObjectURL(item.previewUrl);
          }
        }
        setPendingUploads((prev) => {
          const next = prev.filter((item) => !sentLocalIds.has(item.localId));
          pendingUploadsRef.current = next;
          return next;
        });
      }

      chatAbortRef.current?.abort();
      const controller = new AbortController();
      chatAbortRef.current = controller;

      try {
        const res = await sendFounderDeskChatExact(token, frozenBody, controller.signal);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        await applyChatResponseToThread({
          reqGen,
          controller,
          res,
          targetThreadId,
          optimisticUserTurnId,
          requestId,
          focusInfo: {
            ...(resolvedFocusTaskId !== undefined ? { focusTaskId: resolvedFocusTaskId } : {}),
            ...(resolvedFocusStepId !== undefined ? { focusStepId: resolvedFocusStepId } : {}),
            ...(resolvedFocusStepTitle !== undefined
              ? { focusStepTitle: resolvedFocusStepTitle }
              : {}),
          },
        });
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        removePendingChatSend(targetThreadId, requestId);
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen()) {
          return;
        }
        if (controller.signal.aborted || isAbortError(err)) {
          upsertPendingChatSend({
            ...pendingRecord,
            status: 'unresolved',
            errorMessage: SWITCH_THREAD_ABORT_MESSAGE,
            serverProcessing: false,
          });
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
        }

        const busy = isResourceBusyError(err);
        const errorMessage = busy ? RESOURCE_BUSY_MESSAGE : formatUserFacingError(err);
        upsertPendingChatSend({
          ...pendingRecord,
          status: 'unresolved',
          errorMessage,
          serverProcessing: busy,
        });
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setSendingChat(false);
        }
      }
    },
    [
      applyChatResponseToThread,
      canUseDesk,
      ensureActiveThreadForAction,
      getLiveSessionGen,
      handleUnauthorized,
      isGuardActive,
      markGuardStale,
      preferredIntensity,
      removePendingChatSend,
      retryingPendingId,
      sendingChat,
      session,
      token,
      upsertPendingChatSend,
    ],
  );
  sendChatRef.current = sendChat;

  // INV-5 / INV-6: Reconcile thread messages first, then replay exact frozen payload with SAME requestId
  const retryPendingChatSend = useCallback(
    async (pending: PendingChatSend): Promise<void> => {
      const reqGen = getLiveSessionGen();
      if (
        pending.sessionGen !== reqGen ||
        !canUseDesk ||
        !isGuardActive ||
        sendingChat ||
        retryingPendingId !== null ||
        session === null ||
        token.trim().length === 0
      ) {
        return;
      }

      const trackedPending: SessionPendingChatSend =
        pendingSendsByThreadRef.current[pending.threadId]?.find(
          (item) => item.requestId === pending.requestId,
        ) ?? {
          ...pending,
          companyId: session.companyId,
          principalId: session.principalId,
          status: 'unresolved',
          message: pending.draftText,
          intensity: pending.body.preferredIntensity ?? preferredIntensity,
          ...(pending.body.focusTaskId !== undefined
            ? { focusTaskId: pending.body.focusTaskId }
            : {}),
          ...(pending.body.answerClarificationId !== undefined
            ? { clarificationId: pending.body.answerClarificationId }
            : {}),
        };

      chatAbortRef.current?.abort();
      const controller = new AbortController();
      chatAbortRef.current = controller;

      setChatError(null);
      setRetryingPendingId(pending.requestId);

      try {
        // Step 1: Fetch server thread history first to detect an already-COMPLETED assistant row
        const synced = await fetchThreadMessagesApi(token, pending.threadId, controller.signal);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        const matchedCompletedAssistant = synced.messages.find((msg) => {
          if (msg.role !== 'assistant') {
            return false;
          }
          const meta = readWireMessageMeta(msg);
          return (
            meta.requestId === pending.requestId &&
            (meta.turnState === undefined || meta.turnState === 'COMPLETED')
          );
        });

        if (matchedCompletedAssistant !== undefined) {
          // Original turn already finished on server -> reconcile cleanly WITHOUT resending!
          if (activeThreadRef.current?.threadId === pending.threadId) {
            applySyncedThreadPayload(synced, session);
          }
          removePendingChatSend(pending.threadId, pending.requestId);
          void loadThreadList(threadSearchQueryRef.current, 0, false);
          return;
        }

        // Step 2: Replay exact frozen body with the EXACT SAME requestId (handles none / CLAIMED / HANDED_OFF / INTERRUPTED)
        const res = await sendFounderDeskChatExact(token, trackedPending.body, controller.signal);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        // Reconcile from authoritative thread history (handles CLAIMED recovery & terminal INTERRUPTED replies cleanly)
        try {
          const reconciled = await fetchThreadMessagesApi(
            token,
            res.threadId ?? pending.threadId,
            controller.signal,
          );
          if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
            return;
          }
          if (activeThreadRef.current?.threadId === (res.threadId ?? pending.threadId)) {
            applySyncedThreadPayload(reconciled, session);
          }
        } catch {
          await applyChatResponseToThread({
            reqGen,
            controller,
            res,
            targetThreadId: pending.threadId,
            optimisticUserTurnId: pending.optimisticTurnId,
            requestId: pending.requestId,
            focusInfo: {
              ...(pending.body.focusTaskId !== undefined
                ? { focusTaskId: pending.body.focusTaskId }
                : {}),
              ...(pending.body.focusStepId !== undefined
                ? { focusStepId: pending.body.focusStepId }
                : {}),
            },
          });
        }

        removePendingChatSend(pending.threadId, pending.requestId);

        if (
          res.mode === 'clarification_answered' ||
          (res.clarificationAnsweredId !== undefined && res.clarificationAnsweredId !== null)
        ) {
          const refreshTaskId =
            activeThreadRef.current?.kind === 'task' ? activeThreadRef.current.taskId : null;
          if (refreshTaskId !== null) {
            invalidateTaskCache(refreshTaskId);
            void loadUserDeliverables(refreshTaskId, { force: true }).catch(() => undefined);
          }
          void refreshCore(reqGen);
        }
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen()) {
          return;
        }
        if (controller.signal.aborted || isAbortError(err)) {
          upsertPendingChatSend({
            ...trackedPending,
            status: 'unresolved',
            errorMessage: SWITCH_THREAD_ABORT_MESSAGE,
            serverProcessing: false,
          });
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
        }
        const busy = isResourceBusyError(err);
        upsertPendingChatSend({
          ...trackedPending,
          status: 'unresolved',
          errorMessage: busy ? RESOURCE_BUSY_MESSAGE : formatUserFacingError(err),
          serverProcessing: busy,
        });
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setRetryingPendingId((curr) => (curr === pending.requestId ? null : curr));
        }
      }
    },
    [
      applyChatResponseToThread,
      applySyncedThreadPayload,
      canUseDesk,
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadThreadList,
      loadUserDeliverables,
      markGuardStale,
      preferredIntensity,
      refreshCore,
      removePendingChatSend,
      retryingPendingId,
      sendingChat,
      session,
      token,
      upsertPendingChatSend,
    ],
  );

  const discardPendingChatSend = useCallback(
    (threadId: string, requestId: string): void => {
      const existingList = pendingSendsByThreadRef.current[threadId];
      const found = existingList?.find((item) => item.requestId === requestId);
      const targetOptimisticId = found?.optimisticTurnId ?? null;

      removePendingChatSend(threadId, requestId);

      if (targetOptimisticId !== null && activeThreadRef.current?.threadId === threadId) {
        const filtered = chatTurnsRef.current.filter(
          (turn) => !(turn.id === targetOptimisticId && turn.optimisticPending === true),
        );
        if (filtered.length !== chatTurnsRef.current.length) {
          chatTurnsRef.current = filtered;
          setChatTurns(filtered);
        }
      }
    },
    [removePendingChatSend],
  );

  const restorePreservedHomeDraftIfPresent = useCallback(
    (targetSession: SessionIdentityDto, openedThread: FounderThreadSummaryDto | null): void => {
      if (preservedHomeHandoffRef.current !== null) {
        return;
      }
      const saved = readHomeDraftPayload(targetSession);
      if (saved === null) {
        return;
      }
      preservedHomeHandoffRef.current = saved;
      setPreservedHomeHandoff(saved);
      if (
        openedThread !== null &&
        openedThread.kind === 'inbox' &&
        (saved.threadId === null || saved.threadId === openedThread.threadId)
      ) {
        if (!draftTextByThreadRef.current.has(openedThread.threadId)) {
          draftTextByThreadRef.current.set(openedThread.threadId, saved.draftGoal);
        }
        if (
          activeThreadRef.current?.threadId === openedThread.threadId &&
          composerTextRef.current.trim().length === 0
        ) {
          const nextDraft =
            draftTextByThreadRef.current.get(openedThread.threadId) ?? saved.draftGoal;
          composerTextRef.current = nextDraft;
          setComposerText(nextDraft);
        }
        if (saved.intensity !== null) {
          setPreferredIntensity(saved.intensity);
        }
      }
    },
    [],
  );

  // Route-driven hydration & incoming params handling (`threadId`, `taskId`, `draftGoal`)
  const routeThreadId = route.space === 'workspace' && route.page === 'conversations' ? route.threadId : undefined;
  const routeTaskId = route.space === 'workspace' && route.page === 'conversations' ? route.taskId : undefined;
  const routeDraftGoal = route.space === 'workspace' && route.page === 'conversations' ? route.draftGoal : undefined;

  useEffect(() => {
    if (!canUseDesk || session === null || token.trim().length === 0) {
      return;
    }

    let effectCanceled = false;
    const reqGen = getLiveSessionGen();
    const isCanceled = (): boolean =>
      effectCanceled || !isMountedRef.current || reqGen !== getLiveSessionGen();
    const cleanup = (): void => {
      effectCanceled = true;
      revisionOpSeqRef.current += 1;
    };

    const needsInitialHydration = hydratedSessionGenRef.current !== reqGen;
    const hasRouteTaskId = routeTaskId !== undefined && routeTaskId.trim().length > 0;
    const hasRouteDraftGoal = routeDraftGoal !== undefined && routeDraftGoal.trim().length > 0;

    // 1. If `taskId` is present (e.g. Task Detail's "提出修改意见"), NEVER auto-send,
    // NEVER consume home_draft, and NEVER write `routeDraftGoal` to `composerText` before `openTaskThread` succeeds!
    if (hasRouteTaskId) {
      const targetTaskId = routeTaskId.trim();
      const routeKey = `${reqGen}|${routeThreadId ?? ''}|${targetTaskId}|${hasRouteDraftGoal ? routeDraftGoal.trim() : ''}`;
      if (!needsInitialHydration && lastHandledRouteKeyRef.current === routeKey) {
        return;
      }

      const opSeq = ++revisionOpSeqRef.current;
      let loadingRevision: PendingTaskRevisionDraft | null = null;
      if (hasRouteDraftGoal) {
        loadingRevision = {
          taskId: targetTaskId,
          draftGoal: routeDraftGoal,
          loading: true,
          errorMessage: null,
        };
        pendingTaskRevisionDraftRef.current = loadingRevision;
        setPendingTaskRevisionDraft(loadingRevision);
      }

      const openRequestedTask = async (): Promise<void> => {
        if (needsInitialHydration) {
          await loadThreadList('', 0, false);
          if (isCanceled() || opSeq !== revisionOpSeqRef.current) {
            return;
          }
          hydratedSessionGenRef.current = reqGen;
        }
        const opened = await openTaskThread(targetTaskId, null, { syncUrl: 'none' });
        if (isCanceled() || opSeq !== revisionOpSeqRef.current) {
          return;
        }
        hydratedSessionGenRef.current = reqGen;
        if (opened !== null) {
          if (hasRouteDraftGoal) {
            draftTextByThreadRef.current.set(opened.threadId, routeDraftGoal);
            if (activeThreadRef.current?.threadId === opened.threadId) {
              composerTextRef.current = routeDraftGoal;
              setComposerText(routeDraftGoal);
            }
            pendingTaskRevisionDraftRef.current = null;
            setPendingTaskRevisionDraft(null);
          }
          lastHandledRouteKeyRef.current = `${reqGen}|${opened.threadId}||`;
          replace({
            space: 'workspace',
            page: 'conversations',
            threadId: opened.threadId,
          });
        } else if (hasRouteDraftGoal) {
          const failedRevision: PendingTaskRevisionDraft = {
            taskId: targetTaskId,
            draftGoal: routeDraftGoal,
            loading: false,
            errorMessage: TASK_REVISION_OPEN_FAILED_MESSAGE,
          };
          pendingTaskRevisionDraftRef.current = failedRevision;
          setPendingTaskRevisionDraft(failedRevision);
          lastHandledRouteKeyRef.current = `${reqGen}|${routeThreadId ?? ''}|${targetTaskId}|`;
          replace({
            space: 'workspace',
            page: 'conversations',
            taskId: targetTaskId,
            ...(routeThreadId !== undefined ? { threadId: routeThreadId } : {}),
          });
        } else {
          lastHandledRouteKeyRef.current = routeKey;
        }
      };
      void openRequestedTask();
      return () => {
        cleanup();
        if (
          loadingRevision !== null &&
          isMountedRef.current &&
          pendingTaskRevisionDraftRef.current === loadingRevision
        ) {
          pendingTaskRevisionDraftRef.current = null;
          setPendingTaskRevisionDraft(null);
        }
      };
    }

    // 2. If `draftGoal` arrived without `taskId`, auto-send ONLY when a matching one-time home_draft exists
    if (hasRouteDraftGoal) {
      const trimmedRouteGoal = routeDraftGoal.trim();
      const candidateHandoff = readHomeDraftPayload(session);
      const matchingHomeDraft =
        candidateHandoff !== null && candidateHandoff.draftGoal === trimmedRouteGoal
          ? candidateHandoff
          : null;

      if (matchingHomeDraft !== null) {
        const handoffConsumeKey = `${reqGen}::handoff::${matchingHomeDraft.handoffId ?? matchingHomeDraft.draftGoal}`;
        if (consumedDraftGoalRef.current.has(handoffConsumeKey)) {
          return;
        }

        // Wait cleanly while guard is loading or stale without removing home_draft or marking consumed
        if (guardState === 'loading' || guardStale) {
          if (needsInitialHydration) {
            hydratedSessionGenRef.current = reqGen;
            void loadThreadList('', 0, false);
          }
          return;
        }

        const shouldLoadList =
          needsInitialHydration ||
          (taskThreadsRef.current.length === 0 && inboxThreadRef.current === null);

        const handleMatchedHomeHandoff = async (): Promise<void> => {
          if (shouldLoadList) {
            await loadThreadList('', 0, false);
            if (isCanceled()) {
              return;
            }
            hydratedSessionGenRef.current = reqGen;
          }
          const openedInbox = await openInboxThread({ syncUrl: 'none' });
          if (isCanceled() || consumedDraftGoalRef.current.has(handoffConsumeKey)) {
            return;
          }
          hydratedSessionGenRef.current = reqGen;
          consumedDraftGoalRef.current.add(handoffConsumeKey);
          lastHandledRouteKeyRef.current = `${reqGen}|${openedInbox?.threadId ?? ''}||`;
          replace({
            space: 'workspace',
            page: 'conversations',
            ...(openedInbox !== null ? { threadId: openedInbox.threadId } : {}),
          });

          if (matchingHomeDraft.intensity !== null) {
            setPreferredIntensity(matchingHomeDraft.intensity);
          }

          const preserveBlockedHomeDraft = (): void => {
            const inboxDraftKey = openedInbox?.threadId ?? INBOX_DRAFT_FALLBACK_KEY;
            draftTextByThreadRef.current.set(inboxDraftKey, matchingHomeDraft.draftGoal);
            const isViewingTargetInbox =
              openedInbox !== null
                ? activeThreadRef.current?.threadId === openedInbox.threadId
                : activeThreadRef.current === null || activeThreadRef.current.kind === 'inbox';
            if (isViewingTargetInbox) {
              composerTextRef.current = matchingHomeDraft.draftGoal;
              setComposerText(matchingHomeDraft.draftGoal);
            }
            preservedHomeHandoffRef.current = matchingHomeDraft;
            setPreservedHomeHandoff(matchingHomeDraft);
          };

          if (openedInbox !== null && isGuardActiveRef.current) {
            await sendChatRef.current(matchingHomeDraft.draftGoal, {
              targetThreadOverride: openedInbox,
              ...(matchingHomeDraft.attachmentIds.length > 0
                ? { attachmentIdsOverride: matchingHomeDraft.attachmentIds }
                : {}),
              ...(matchingHomeDraft.intensity !== null
                ? { intensityOverride: matchingHomeDraft.intensity }
                : {}),
              homeDraftStorageKeyToConsume: matchingHomeDraft.storageKey,
            });
            if (isCanceled()) {
              return;
            }
            // If sendChat returned before capturing home_draft (e.g. guard flipped stale mid-await), preserve handoff
            const remaining = readHomeDraftPayload(session);
            if (remaining !== null && remaining.handoffId === matchingHomeDraft.handoffId) {
              preserveBlockedHomeDraft();
            }
          } else {
            // Preserve full handoff (goal, attachments, intensity) and keep home_draft until sent or discarded
            preserveBlockedHomeDraft();
          }
        };

        void handleMatchedHomeHandoff();
        return cleanup;
      }

      // No matching one-time Home handoff -> NEVER auto-send; open inbox, prefill ONLY inbox draft, strip URL param
      const prefillKey = `${reqGen}::prefill::${trimmedRouteGoal}`;
      if (consumedDraftGoalRef.current.has(prefillKey)) {
        return;
      }

      const handleExternalDraftPrefill = async (): Promise<void> => {
        if (needsInitialHydration) {
          await loadThreadList('', 0, false);
          if (isCanceled()) {
            return;
          }
          hydratedSessionGenRef.current = reqGen;
        }
        const openedInbox = await openInboxThread({ syncUrl: 'none' });
        if (isCanceled() || consumedDraftGoalRef.current.has(prefillKey)) {
          return;
        }
        hydratedSessionGenRef.current = reqGen;
        consumedDraftGoalRef.current.add(prefillKey);
        const inboxDraftKey = openedInbox?.threadId ?? INBOX_DRAFT_FALLBACK_KEY;
        draftTextByThreadRef.current.set(inboxDraftKey, routeDraftGoal);
        const isViewingInbox =
          openedInbox !== null
            ? activeThreadRef.current?.threadId === openedInbox.threadId
            : activeThreadRef.current === null || activeThreadRef.current.kind === 'inbox';
        if (isViewingInbox) {
          composerTextRef.current = routeDraftGoal;
          setComposerText(routeDraftGoal);
        }
        lastHandledRouteKeyRef.current = `${reqGen}|${openedInbox?.threadId ?? ''}||`;
        replace({
          space: 'workspace',
          page: 'conversations',
          ...(openedInbox !== null ? { threadId: openedInbox.threadId } : {}),
        });
      };

      void handleExternalDraftPrefill();
      return cleanup;
    }

    const routeKey = `${reqGen}|${routeThreadId ?? ''}|${routeTaskId ?? ''}|`;
    if (!needsInitialHydration && lastHandledRouteKeyRef.current === routeKey) {
      return;
    }

    // 3. Explicit threadId param
    if (routeThreadId !== undefined && routeThreadId.trim().length > 0) {
      const targetThreadId = routeThreadId.trim();
      const openRequestedThread = async (): Promise<void> => {
        if (needsInitialHydration) {
          await loadThreadList('', 0, false);
          if (isCanceled()) {
            return;
          }
          hydratedSessionGenRef.current = reqGen;
        }
        let targetThread = activeThreadRef.current;
        if (targetThread?.threadId !== targetThreadId) {
          targetThread = await openThreadById(targetThreadId, { syncUrl: 'none' });
          if (isCanceled()) {
            return;
          }
        }
        hydratedSessionGenRef.current = reqGen;
        lastHandledRouteKeyRef.current = routeKey;
        restorePreservedHomeDraftIfPresent(session, targetThread);
      };
      void openRequestedThread();
      return cleanup;
    }

    // 4. Bare #/conversations: hydrate list, restore saved pointer or fall back to inbox
    if (needsInitialHydration || activeThreadRef.current === null) {
      const hydrateDefault = async (): Promise<void> => {
        const listed = await loadThreadList('', 0, false);
        if (isCanceled()) {
          return;
        }
        if (listed === null) {
          hydratedSessionGenRef.current = reqGen;
          lastHandledRouteKeyRef.current = routeKey;
          return;
        }
        let savedThreadId: string | null = null;
        if (typeof window !== 'undefined') {
          try {
            const stored = window.sessionStorage.getItem(getActiveThreadStorageKey(session));
            if (stored !== null && stored.trim().length > 0) {
              savedThreadId = stored.trim();
            }
          } catch {
            // ignore storage errors
          }
        }
        if (savedThreadId !== null && savedThreadId !== listed.inboxThread.threadId) {
          const loadedSaved = await openThreadById(savedThreadId, { syncUrl: 'none' });
          if (isCanceled()) {
            return;
          }
          if (loadedSaved !== null) {
            hydratedSessionGenRef.current = reqGen;
            lastHandledRouteKeyRef.current = `${reqGen}|${loadedSaved.threadId}||`;
            replace({
              space: 'workspace',
              page: 'conversations',
              threadId: loadedSaved.threadId,
            });
            restorePreservedHomeDraftIfPresent(session, loadedSaved);
            return;
          }
        }
        const openedInbox = await openThreadById(listed.inboxThread.threadId, {
          syncUrl: 'none',
        });
        if (isCanceled()) {
          return;
        }
        if (openedInbox !== null) {
          hydratedSessionGenRef.current = reqGen;
          lastHandledRouteKeyRef.current = `${reqGen}|${openedInbox.threadId}||`;
          replace({
            space: 'workspace',
            page: 'conversations',
            threadId: openedInbox.threadId,
          });
          restorePreservedHomeDraftIfPresent(session, openedInbox);
        } else {
          hydratedSessionGenRef.current = reqGen;
          lastHandledRouteKeyRef.current = routeKey;
        }
      };
      void hydrateDefault();
      return cleanup;
    }
  }, [
    canUseDesk,
    getLiveSessionGen,
    guardStale,
    guardState,
    isGuardActive,
    loadThreadList,
    openInboxThread,
    openTaskThread,
    openThreadById,
    replace,
    restorePreservedHomeDraftIfPresent,
    routeDraftGoal,
    routeTaskId,
    routeThreadId,
    session,
    sessionGen,
    token,
  ]);

  // Active task identification & scoped deliverables / task detail hydration (NO 5s refetch storm)
  const activeTaskId =
    activeThread?.kind === 'task' && activeThread.taskId !== null ? activeThread.taskId : null;
  activeTaskIdRef.current = activeTaskId;
  const effectiveLoadingActiveDeliverables =
    loadingActiveDeliverables ||
    (activeTaskId !== null && Boolean(revalidatingDeliverablesByTask[activeTaskId]));
  loadingActiveDeliverablesRef.current = effectiveLoadingActiveDeliverables;

  const overviewActiveTask = activeTaskId !== null ? (tasksById.get(activeTaskId) ?? null) : null;
  const detailActiveTask = activeTaskId !== null ? (taskDetailsByTask[activeTaskId] ?? null) : null;
  const activeTask = overviewActiveTask ?? detailActiveTask;
  const activeTaskFingerprint = buildTaskFingerprint(overviewActiveTask ?? undefined);

  const beginActiveDeliverablesLoad = useCallback(
    (taskId: string, reqGen: number): (() => void) => {
      const nextCount = (activeDeliverablesLoadCountByTaskRef.current.get(taskId) ?? 0) + 1;
      activeDeliverablesLoadCountByTaskRef.current.set(taskId, nextCount);
      if (activeTaskIdRef.current === taskId) {
        loadingActiveDeliverablesRef.current = true;
        setLoadingActiveDeliverables(true);
      }

      let finished = false;
      return () => {
        if (finished) {
          return;
        }
        finished = true;
        if (reqGen !== getLiveSessionGen()) {
          return;
        }
        const currCount = activeDeliverablesLoadCountByTaskRef.current.get(taskId) ?? 0;
        if (currCount <= 1) {
          activeDeliverablesLoadCountByTaskRef.current.delete(taskId);
        } else {
          activeDeliverablesLoadCountByTaskRef.current.set(taskId, currCount - 1);
        }
        if (!isMountedRef.current) {
          return;
        }
        if (activeTaskIdRef.current === taskId) {
          const nextLocalLoading =
            (activeDeliverablesLoadCountByTaskRef.current.get(taskId) ?? 0) > 0;
          loadingActiveDeliverablesRef.current =
            nextLocalLoading || Boolean(revalidatingDeliverablesByTaskRef.current[taskId]);
          setLoadingActiveDeliverables(nextLocalLoading);
        }
      };
    },
    [getLiveSessionGen],
  );

  useEffect(() => {
    if (!isAuthenticated || activeTaskId === null) {
      loadingActiveDeliverablesRef.current = false;
      setLoadingActiveDeliverables(false);
      return;
    }

    const reqGen = getLiveSessionGen();
    const targetTaskId = activeTaskId;
    const finishLoad = beginActiveDeliverablesLoad(targetTaskId, reqGen);

    const fetchContext = async (): Promise<void> => {
      try {
        const jobs: Promise<unknown>[] = [loadUserDeliverables(targetTaskId)];
        if (tasksByIdRef.current.get(targetTaskId) === undefined) {
          jobs.push(loadTaskDetailById(targetTaskId));
        }
        await Promise.allSettled(jobs);
      } finally {
        finishLoad();
      }
    };

    void fetchContext();
    return () => {
      finishLoad();
    };
  }, [
    activeTaskFingerprint,
    activeTaskId,
    beginActiveDeliverablesLoad,
    getLiveSessionGen,
    isAuthenticated,
    loadTaskDetailById,
    loadUserDeliverables,
    sessionGen,
  ]);

  const activeDeliverables =
    activeTaskId !== null ? (userDeliverablesByTask[activeTaskId] ?? null) : null;
  const activeDeliverablesError =
    activeTaskId !== null ? (taskErrorsByTask[activeTaskId]?.message ?? null) : null;

  // Keep thread header task status synced when active deliverables refresh
  useEffect(() => {
    if (activeDeliverables !== null && activeTaskId === activeDeliverables.taskId) {
      activeThreadTaskStatusRef.current = activeDeliverables.status;
      setActiveThreadTaskStatus(activeDeliverables.status);
      setActiveThreadTaskBusinessStatus(activeDeliverables.businessStatus);
    }
  }, [activeDeliverables, activeTaskId]);

  const activeTaskApprovals = useMemo(() => {
    if (activeTaskId === null) {
      return [] as readonly PendingApprovalDto[];
    }
    return approvals.filter((item) => item.taskId === activeTaskId);
  }, [activeTaskId, approvals]);

  const refreshActiveTaskContext = useCallback(async (): Promise<void> => {
    const reqGen = getLiveSessionGen();
    if (activeTaskId === null) {
      await refreshCore(reqGen);
      return;
    }
    const targetTaskId = activeTaskId;
    invalidateTaskCache(targetTaskId);
    const finishLoad = beginActiveDeliverablesLoad(targetTaskId, reqGen);
    try {
      await Promise.allSettled([
        loadUserDeliverables(targetTaskId, { force: true }),
        ...(tasksByIdRef.current.get(targetTaskId) === undefined
          ? [loadTaskDetailById(targetTaskId, { force: true })]
          : []),
        refreshCore(reqGen),
      ]);
    } finally {
      finishLoad();
    }
  }, [
    activeTaskId,
    beginActiveDeliverablesLoad,
    getLiveSessionGen,
    invalidateTaskCache,
    loadTaskDetailById,
    loadUserDeliverables,
    refreshCore,
  ]);

  // Thread sidebar actions
  const handleThreadSearchChange = useCallback(
    (nextQuery: string): void => {
      setThreadSearchQuery(nextQuery);
      threadSearchQueryRef.current = nextQuery;
      if (searchDebounceTimerRef.current !== null) {
        window.clearTimeout(searchDebounceTimerRef.current);
      }
      searchDebounceTimerRef.current = window.setTimeout(() => {
        searchDebounceTimerRef.current = null;
        void loadThreadList(nextQuery, 0, false);
      }, 240);
    },
    [loadThreadList],
  );

  const reloadThreadList = useCallback(async (): Promise<void> => {
    await loadThreadList(threadSearchQueryRef.current, 0, false);
  }, [loadThreadList]);

  const loadMoreThreads = useCallback(async (): Promise<void> => {
    if (loadingMoreThreads || !hasMoreTaskThreads) {
      return;
    }
    await loadThreadList(threadSearchQueryRef.current, taskThreadsRef.current.length, true);
  }, [hasMoreTaskThreads, loadThreadList, loadingMoreThreads]);

  const selectInboxThread = useCallback(async (): Promise<void> => {
    await openInboxThread({ syncUrl: 'push' });
  }, [openInboxThread]);

  const selectThreadById = useCallback(
    async (threadId: string): Promise<void> => {
      await openThreadById(threadId, { syncUrl: 'push' });
    },
    [openThreadById],
  );

  const selectTaskThread = useCallback(
    async (taskId: string, knownThreadId?: string | null): Promise<void> => {
      await openTaskThread(taskId, knownThreadId, { syncUrl: 'push' });
    },
    [openTaskThread],
  );

  const startNewInboxThread = useCallback(async (): Promise<void> => {
    if (
      !canUseDesk ||
      !isGuardActive ||
      session === null ||
      sendingChat ||
      retryingPendingId !== null ||
      archivingInbox ||
      token.trim().length === 0
    ) {
      return;
    }

    const reqGen = getLiveSessionGen();
    abortActiveChatForThreadSwitch();
    threadLoadAbortRef.current?.abort();
    const controller = new AbortController();
    threadLoadAbortRef.current = controller;

    clearAllPendingUploads();
    setSendingChat(false);
    setRetryingPendingId(null);
    setChatError(null);
    setThreadLoadFailure(null);
    setDraftErrorByProposal({});
    setFocusedReview(null);
    setArchivingInbox(true);

    try {
      const created = await createOrOpenFounderThreadApi(
        token,
        { kind: 'inbox', archivePrevious: true },
        controller.signal,
      );
      if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
        return;
      }
      const leavingThread = activeThreadRef.current;
      if (leavingThread !== null) {
        if (leavingThread.kind === 'task') {
          draftTextByThreadRef.current.set(leavingThread.threadId, composerTextRef.current);
        } else {
          draftTextByThreadRef.current.delete(leavingThread.threadId);
        }
      }
      draftTextByThreadRef.current.delete(INBOX_DRAFT_FALLBACK_KEY);
      draftTextByThreadRef.current.delete(created.threadId);
      composerTextRef.current = '';
      setComposerText('');

      inboxThreadRef.current = created;
      activeThreadRef.current = created;
      activeThreadTaskStatusRef.current = null;
      chatTurnsRef.current = [];
      threadAttachmentsRef.current = [];

      setInboxThread(created);
      setActiveThread(created);
      setActiveThreadTaskStatus(null);
      setActiveThreadTaskBusinessStatus(null);
      setChatTurns([]);
      setThreadAttachments([]);
      saveActiveThreadPointer(created.threadId, session);
      navigate({
        space: 'workspace',
        page: 'conversations',
        threadId: created.threadId,
      });
      void loadThreadList(threadSearchQueryRef.current, 0, false);
    } catch (err: unknown) {
      if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (isCompanyStoppedError(err) || isConflictCasError(err)) {
        markGuardStale(reqGen);
      }
      setChatError(formatUserFacingError(err));
    } finally {
      if (threadLoadAbortRef.current === controller) {
        threadLoadAbortRef.current = null;
      }
      if (reqGen === getLiveSessionGen()) {
        setArchivingInbox(false);
      }
    }
  }, [
    abortActiveChatForThreadSwitch,
    archivingInbox,
    canUseDesk,
    clearAllPendingUploads,
    getLiveSessionGen,
    handleUnauthorized,
    isGuardActive,
    loadThreadList,
    markGuardStale,
    navigate,
    retryingPendingId,
    saveActiveThreadPointer,
    sendingChat,
    session,
    token,
  ]);

  // Multimodal file upload domain
  const startSingleFileUpload = useCallback(
    async (localId: string, file: File): Promise<void> => {
      const reqGen = getLiveSessionGen();
      if (!canUseDesk || !isGuardActive || token.trim().length === 0) {
        return;
      }

      const controller = new AbortController();
      uploadAbortMapRef.current.set(localId, controller);

      let targetThread: FounderThreadSummaryDto | null = null;
      try {
        targetThread = await ensureActiveThreadForAction();
      } catch (err: unknown) {
        uploadAbortMapRef.current.delete(localId);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
        }
        setPendingUploads((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, status: 'error', errorMessage: formatUserFacingError(err) }
              : item,
          ),
        );
        return;
      }

      if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
        uploadAbortMapRef.current.delete(localId);
        return;
      }

      const targetTaskId =
        targetThread !== null &&
        targetThread.kind === 'task' &&
        targetThread.taskId !== null &&
        (tasksByIdRef.current.get(targetThread.taskId)?.status ??
          activeThreadTaskStatusRef.current) !== 'COMPLETED'
          ? targetThread.taskId
          : undefined;

      try {
        const uploaded = await uploadFounderAttachmentApi(token, file, {
          ...(targetThread !== null ? { threadId: targetThread.threadId } : {}),
          ...(targetTaskId !== undefined ? { taskId: targetTaskId } : {}),
          onProgress: (pct) => {
            if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
              return;
            }
            setPendingUploads((prev) =>
              prev.map((item) => (item.localId === localId ? { ...item, progress: pct } : item)),
            );
          },
          signal: controller.signal,
        });

        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        setPendingUploads((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'ready',
                  progress: 100,
                  attachment: uploaded,
                  errorMessage: null,
                }
              : item,
          ),
        );
        setThreadAttachments((prev) => {
          const next = mergeAttachmentsUnique(prev, [uploaded]);
          threadAttachmentsRef.current = next;
          return next;
        });
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
        }
        setPendingUploads((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, status: 'error', errorMessage: formatUserFacingError(err) }
              : item,
          ),
        );
      } finally {
        if (uploadAbortMapRef.current.get(localId) === controller) {
          uploadAbortMapRef.current.delete(localId);
        }
      }
    },
    [
      canUseDesk,
      ensureActiveThreadForAction,
      getLiveSessionGen,
      handleUnauthorized,
      isGuardActive,
      markGuardStale,
      token,
    ],
  );

  const enqueueFilesForUpload = useCallback(
    (files: readonly File[]): void => {
      if (!canUseDesk || !isGuardActive || files.length === 0) {
        return;
      }
      const newItems: PendingUploadItem[] = [];
      for (const file of files) {
        const localId = newIdempotencyKey();
        const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
        newItems.push({
          localId,
          file,
          filename: file.name || '未命名素材',
          byteLength: file.size,
          mimeType: file.type || 'application/octet-stream',
          previewUrl,
          status: 'uploading',
          progress: 0,
          attachment: null,
          errorMessage: null,
        });
      }
      setPendingUploads((prev) => {
        const next = [...prev, ...newItems];
        pendingUploadsRef.current = next;
        return next;
      });
      for (const item of newItems) {
        void startSingleFileUpload(item.localId, item.file);
      }
    },
    [canUseDesk, isGuardActive, startSingleFileUpload],
  );

  const handleFileInputChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>): void => {
      const selected = e.target.files !== null ? Array.from(e.target.files) : [];
      e.target.value = '';
      if (selected.length > 0) {
        enqueueFilesForUpload(selected);
      }
    },
    [enqueueFilesForUpload],
  );

  const handleRemovePendingUpload = useCallback((localId: string): void => {
    const controller = uploadAbortMapRef.current.get(localId);
    if (controller !== undefined) {
      controller.abort();
      uploadAbortMapRef.current.delete(localId);
    }
    setPendingUploads((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target !== undefined && target.previewUrl !== null) {
        URL.revokeObjectURL(target.previewUrl);
      }
      const next = prev.filter((item) => item.localId !== localId);
      pendingUploadsRef.current = next;
      return next;
    });
  }, []);

  const handleRetryPendingUpload = useCallback(
    (localId: string): void => {
      if (!canUseDesk || !isGuardActive) {
        return;
      }
      const target = pendingUploadsRef.current.find((item) => item.localId === localId);
      if (target === undefined || target.status === 'uploading') {
        return;
      }
      setPendingUploads((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: 'uploading', progress: 0, errorMessage: null }
            : item,
        ),
      );
      void startSingleFileUpload(localId, target.file);
    },
    [canUseDesk, isGuardActive, startSingleFileUpload],
  );

  const handleComposerDragEnter = useCallback((e: DragEvent<HTMLElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) {
      return;
    }
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleComposerDragOver = useCallback((e: DragEvent<HTMLElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleComposerDragLeave = useCallback((e: DragEvent<HTMLElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) {
      return;
    }
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleComposerDrop = useCallback(
    (e: DragEvent<HTMLElement>): void => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (sendingChat || !canUseDesk || !isGuardActive) {
        return;
      }
      const droppedFiles = Array.from(e.dataTransfer.files);
      if (droppedFiles.length > 0) {
        enqueueFilesForUpload(droppedFiles);
      }
    },
    [canUseDesk, enqueueFilesForUpload, isGuardActive, sendingChat],
  );

  const handleComposerPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>): void => {
      if (sendingChat || !canUseDesk || !isGuardActive) {
        return;
      }
      const pastedFiles: File[] = [];
      for (const item of Array.from(e.clipboardData.items)) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file !== null) {
            pastedFiles.push(file);
          }
        }
      }
      if (pastedFiles.length > 0) {
        const plainText = e.clipboardData.getData('text/plain');
        if (plainText.length === 0) {
          e.preventDefault();
        }
        enqueueFilesForUpload(pastedFiles);
      }
    },
    [canUseDesk, enqueueFilesForUpload, isGuardActive, sendingChat],
  );

  // Proposal candidate attachments (unbound thread input attachments + ready uploads)
  const proposalCandidateAttachmentIds = useMemo(() => {
    const alreadyDispatchedIds = new Set<string>();
    for (const turn of chatTurns) {
      if (turn.dispatch !== undefined) {
        for (const id of turn.dispatch.attachmentIds) {
          alreadyDispatchedIds.add(id);
        }
      }
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    const consider = (att: MediaAttachmentPublicDto): void => {
      if (
        att.direction === 'input' &&
        att.taskId === null &&
        !alreadyDispatchedIds.has(att.attachmentId) &&
        !seen.has(att.attachmentId)
      ) {
        seen.add(att.attachmentId);
        ids.push(att.attachmentId);
      }
    };
    for (const att of threadAttachments) {
      consider(att);
    }
    for (const turn of chatTurns) {
      for (const att of turn.attachments) {
        consider(att);
      }
    }
    for (const upload of pendingUploads) {
      if (upload.status === 'ready' && upload.attachment !== null) {
        consider(upload.attachment);
      }
    }
    return ids;
  }, [chatTurns, pendingUploads, threadAttachments]);

  // Proposal edit & bind-before-READY dispatch domain
  const updateProposalDraft = useCallback(
    (
      turnId: string,
      updater: (current: EditableProposalDraft) => EditableProposalDraft,
    ): void => {
      const nextTurns = chatTurnsRef.current.map((turn) => {
        if (turn.id !== turnId || turn.draft === undefined) {
          return turn;
        }
        return {
          ...turn,
          draft: updater(turn.draft),
        };
      });
      chatTurnsRef.current = nextTurns;
      setChatTurns(nextTurns);
    },
    [],
  );

  const executeProposalDispatch = useCallback(
    async (
      sourceMessageId: string,
      proposalId: string,
      publicDraft: PublicProposalDto,
      attachmentIds: readonly string[],
    ): Promise<void> => {
      if (!canUseDesk || !isGuardActive || confirmingProposalId !== null) {
        return;
      }
      const reqGen = getLiveSessionGen();

      let targetThread: FounderThreadSummaryDto | null = activeThreadRef.current;
      if (targetThread === null) {
        try {
          targetThread = await ensureActiveThreadForAction();
        } catch (err: unknown) {
          if (reqGen !== getLiveSessionGen() || isAbortError(err)) {
            return;
          }
          if (isUnauthorizedApiError(err)) {
            handleUnauthorized(undefined, reqGen);
            return;
          }
          if (isCompanyStoppedError(err) || isConflictCasError(err)) {
            markGuardStale(reqGen);
          }
          setDraftErrorByProposal((prev) => ({
            ...prev,
            [proposalId]: { message: formatUserFacingError(err), retryable: true },
          }));
          return;
        }
      }

      if (targetThread === null || reqGen !== getLiveSessionGen()) {
        return;
      }

      setDraftErrorByProposal((prev) => {
        if (!(proposalId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[proposalId];
        return next;
      });

      dispatchAbortRef.current?.abort();
      const controller = new AbortController();
      dispatchAbortRef.current = controller;
      setConfirmingProposalId(proposalId);

      try {
        const res = await dispatchProposalInThreadApi(
          token,
          targetThread.threadId,
          {
            sourceMessageId,
            proposalId,
            draft: publicDraft,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          },
          controller.signal,
        );
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        const nextTurns = chatTurnsRef.current.map((turn) =>
          turn.id === sourceMessageId || turn.proposalId === proposalId
            ? { ...turn, dispatch: res.dispatch }
            : turn,
        );
        chatTurnsRef.current = nextTurns;
        setChatTurns(nextTurns);

        if (attachmentIds.length > 0) {
          const boundSet = new Set(attachmentIds);
          setPendingUploads((prev) => {
            const remaining: PendingUploadItem[] = [];
            for (const item of prev) {
              if (item.attachment !== null && boundSet.has(item.attachment.attachmentId)) {
                if (item.previewUrl !== null) {
                  URL.revokeObjectURL(item.previewUrl);
                }
              } else {
                remaining.push(item);
              }
            }
            pendingUploadsRef.current = remaining;
            return remaining;
          });
        }

        void refreshCore(reqGen);
        void loadThreadList(threadSearchQueryRef.current, 0, false);
        void openThreadById(res.taskThreadId, { syncUrl: 'push' });
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
        }
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: {
            message: formatUserFacingError(err),
            retryable: true,
          },
        }));
      } finally {
        if (dispatchAbortRef.current === controller) {
          dispatchAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setConfirmingProposalId((curr) => (curr === proposalId ? null : curr));
        }
      }
    },
    [
      canUseDesk,
      confirmingProposalId,
      ensureActiveThreadForAction,
      getLiveSessionGen,
      handleUnauthorized,
      isGuardActive,
      loadThreadList,
      markGuardStale,
      openThreadById,
      refreshCore,
      token,
    ],
  );

  const confirmProposal = useCallback(
    async (turn: ChatTurnItem): Promise<void> => {
      if (
        turn.proposalId === undefined ||
        turn.draft === undefined ||
        !canUseDesk ||
        !isGuardActive ||
        confirmingProposalId !== null
      ) {
        return;
      }

      const proposalId = turn.proposalId;
      if (isProposalTurnBlocked(turn)) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: {
            message:
              '当前方案所需的工具、角色或能力暂不可用，请先按替代建议调整为可执行方案后再启动。',
            retryable: false,
          },
        }));
        return;
      }

      const normalized = normalizeProposalDraft(turn.draft);
      if (!normalized.ok) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: { message: normalized.message, retryable: false },
        }));
        return;
      }

      await executeProposalDispatch(
        turn.id,
        proposalId,
        normalized.proposal,
        proposalCandidateAttachmentIds,
      );
    },
    [
      canUseDesk,
      confirmingProposalId,
      executeProposalDispatch,
      isGuardActive,
      proposalCandidateAttachmentIds,
    ],
  );

  const retryProposalDispatch = useCallback(
    async (turn: ChatTurnItem): Promise<void> => {
      if (isProposalTurnBlocked(turn)) {
        if (turn.proposalId !== undefined) {
          setDraftErrorByProposal((prev) => ({
            ...prev,
            [turn.proposalId!]: {
              message:
                '当前方案所需的工具、角色或能力暂不可用，请先按替代建议调整为可执行方案后再启动。',
              retryable: false,
            },
          }));
        }
        return;
      }
      if (turn.dispatch === undefined) {
        await confirmProposal(turn);
        return;
      }
      await executeProposalDispatch(
        turn.id,
        turn.dispatch.proposalId,
        turn.dispatch.publicProposal,
        turn.dispatch.attachmentIds,
      );
    },
    [confirmProposal, executeProposalDispatch],
  );

  // Mid-flight plan revision domain
  const applyPlanRevision = useCallback(
    async (turn: ChatTurnItem): Promise<void> => {
      const revision = turn.planRevision;
      if (
        revision === undefined ||
        revision === null ||
        replanningTurnId !== null ||
        !isGuardActive ||
        !canUseDesk ||
        token.trim().length === 0
      ) {
        return;
      }

      const targetTaskId = resolveRevisionTargetTaskId(
        revision,
        turn.focusTaskId,
        activeThreadRef.current?.kind === 'task' ? activeThreadRef.current.taskId : null,
        activeTaskId,
      );

      if (targetTaskId === null) {
        setReplanErrorByTurnId((prev) => ({
          ...prev,
          [turn.id]: '未定位到需要调整的任务，请先进入对应的任务会话。',
        }));
        return;
      }

      if (!hasValidRevisionBaseVersions(revision)) {
        setStaleReplanByTurnId((prev) => ({ ...prev, [turn.id]: true }));
        setReplanErrorByTurnId((prev) => ({
          ...prev,
          [turn.id]: '当前任务计划已发生变更，该调整建议已过期，请重新生成最新调整预览。',
        }));
        return;
      }

      const loadedDeliverable = userDeliverablesByTaskRef.current[targetTaskId];
      const loadedTask = tasksByIdRef.current.get(targetTaskId);
      const currentPlanVersion = loadedDeliverable?.planVersion ?? loadedTask?.planVersion;
      if (currentPlanVersion !== undefined && currentPlanVersion !== revision.basePlanVersion) {
        setStaleReplanByTurnId((prev) => ({ ...prev, [turn.id]: true }));
        setReplanErrorByTurnId((prev) => ({
          ...prev,
          [turn.id]: '当前任务计划已发生变更，该调整建议已过期，请重新生成最新调整预览。',
        }));
        return;
      }

      const reqGen = getLiveSessionGen();
      replanAbortRef.current?.abort();
      const controller = new AbortController();
      replanAbortRef.current = controller;

      setReplanningTurnId(turn.id);
      setReplanErrorByTurnId((prev) => {
        if (!(turn.id in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[turn.id];
        return next;
      });

      const trimmedRevisionId =
        revision.revisionId !== undefined && revision.revisionId.trim().length > 0
          ? revision.revisionId.trim()
          : undefined;
      const deterministicIdempotencyKey =
        trimmedRevisionId !== undefined
          ? `replan-rev:${trimmedRevisionId}`
          : `replan-turn:${turn.id}:v${revision.baseTaskVersion}:p${revision.basePlanVersion}`;

      try {
        const res = await replanTaskInDeskApi(
          token,
          targetTaskId,
          {
            ...(trimmedRevisionId !== undefined ? { revisionId: trimmedRevisionId } : {}),
            expectedVersion: revision.baseTaskVersion,
            expectedPlanVersion: revision.basePlanVersion,
            changeSummary: revision.summary,
            ...(revision.newGoal !== undefined && revision.newGoal !== null
              ? { newGoal: revision.newGoal }
              : {}),
            ...(revision.newAcceptanceCriteria !== undefined
              ? { newAcceptanceCriteria: revision.newAcceptanceCriteria }
              : {}),
            reuseStepKeys: revision.reuseStepKeys,
            cancelStepKeys: revision.cancelStepKeys,
            ...(revision.supersedeStepKeys !== undefined && revision.supersedeStepKeys.length > 0
              ? { supersedeStepKeys: revision.supersedeStepKeys }
              : {}),
            addSteps: revision.addSteps,
            ...(revision.willInvalidateApprovals !== undefined
              ? { invalidateAllPendingApprovals: revision.willInvalidateApprovals }
              : {}),
            idempotencyKey: deterministicIdempotencyKey,
          },
          controller.signal,
        );

        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        const invalidatedCount = res.invalidatedApprovalIds?.length ?? 0;
        setAppliedReplanByTurnId((prev) => ({
          ...prev,
          [turn.id]: {
            planVersion: res.planVersion,
            invalidatedApprovalsCount: invalidatedCount,
          },
        }));
        setStaleReplanByTurnId((prev) => {
          if (!(turn.id in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[turn.id];
          return next;
        });
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [targetTaskId]: {
            tone: 'info',
            text:
              invalidatedCount > 0
                ? `已升级至第 ${res.planVersion} 版计划并继续执行，同时作废 ${invalidatedCount} 项旧待审批事项。`
                : `已升级至第 ${res.planVersion} 版计划并继续执行。`,
          },
        }));

        invalidateTaskCache(targetTaskId);
        await Promise.allSettled([
          loadUserDeliverables(targetTaskId, { force: true }),
          refreshCore(reqGen),
        ]);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        void loadThreadList(threadSearchQueryRef.current, 0, false);
        if (
          activeThreadRef.current?.kind === 'task' &&
          activeThreadRef.current.taskId === targetTaskId
        ) {
          void openThreadById(activeThreadRef.current.threadId, {
            silent: true,
            preserveUploads: true,
            syncUrl: 'none',
          });
        }
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err)) {
          markGuardStale(reqGen);
        }
        if (isConflictCasError(err)) {
          markGuardStale(reqGen);
          setStaleReplanByTurnId((prev) => ({ ...prev, [turn.id]: true }));
          setReplanErrorByTurnId((prev) => ({
            ...prev,
            [turn.id]: '当前任务计划刚刚已更新，该建议已过期，请重新生成最新调整预览。',
          }));
          invalidateTaskCache(targetTaskId);
          void loadUserDeliverables(targetTaskId, { force: true }).catch(() => undefined);
          return;
        }
        setReplanErrorByTurnId((prev) => ({
          ...prev,
          [turn.id]: formatUserFacingError(err),
        }));
      } finally {
        if (replanAbortRef.current === controller) {
          replanAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setReplanningTurnId((curr) => (curr === turn.id ? null : curr));
        }
      }
    },
    [
      activeTaskId,
      canUseDesk,
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadThreadList,
      loadUserDeliverables,
      markGuardStale,
      openThreadById,
      refreshCore,
      replanningTurnId,
      token,
    ],
  );

  const requestFreshRevisionPreview = useCallback(
    (turn: ChatTurnItem, targetTaskId: string | null): void => {
      const rev = turn.planRevision;
      if (rev === undefined || rev === null) {
        return;
      }
      const summaryExcerpt = rev.summary.trim();
      const prompt =
        summaryExcerpt.length > 0
          ? `当前计划已更新，请基于最新计划版本重新生成「${summaryExcerpt}」的方案调整预览。`
          : '当前计划已更新，请基于最新计划版本重新生成最新的方案调整预览。';
      const hasUploading = pendingUploadsRef.current.some((item) => item.status === 'uploading');
      if (canUseDesk && isGuardActive && !sendingChat && !hasUploading) {
        void sendChat(prompt, {
          ...(targetTaskId !== null ? { focusTaskIdOverride: targetTaskId } : {}),
        });
        return;
      }
      setComposerTextForActiveThread(prompt);
    },
    [canUseDesk, isGuardActive, sendChat, sendingChat, setComposerTextForActiveThread],
  );

  const requestAlternativeProposal = useCallback(
    (turn: ChatTurnItem): void => {
      const blockers = turn.capabilityBlockers ?? [];
      const altSnippets = blockers.flatMap((b) => getCapabilityBlockerAlternatives(b)).slice(0, 3);
      const prompt =
        altSnippets.length > 0
          ? `请避开当前不可用的能力，结合替代建议（${altSnippets.join('；')}）重新生成一份可直接启动执行的可行方案。`
          : '请避开当前不可用的工具或能力，重新生成一份当前可直接启动执行的可行替代方案。';
      const hasUploading = pendingUploadsRef.current.some((item) => item.status === 'uploading');
      if (canUseDesk && isGuardActive && !sendingChat && !hasUploading) {
        void sendChat(prompt, {
          ...(turn.focusTaskId !== undefined ? { focusTaskIdOverride: turn.focusTaskId } : {}),
        });
        return;
      }
      setComposerTextForActiveThread(prompt);
    },
    [canUseDesk, isGuardActive, sendChat, sendingChat, setComposerTextForActiveThread],
  );

  // Step verification domain (INV-3: strictly binds expectedResultId, reloads on 409 CONFLICT_CAS)
  const verifyStep = useCallback(
    async (
      taskId: string,
      step: TaskDeliverableStepUserDto,
      verdict: 'PASS' | 'RETRY' | 'FAIL',
    ): Promise<void> => {
      const isTaskRevalidating =
        Boolean(revalidatingDeliverablesByTaskRef.current[taskId]) ||
        (activeTaskIdRef.current === taskId && loadingActiveDeliverablesRef.current);
      if (
        !isGuardActive ||
        verifyingStepId !== null ||
        isTaskRevalidating ||
        token.trim().length === 0
      ) {
        return;
      }
      const expectedResultId = step.resultId?.trim() ?? '';
      if (expectedResultId.length === 0) {
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: {
            tone: 'warn',
            text: '当前步骤尚未返回可核验的成果版本，请刷新任务上下文后再确认验收。',
          },
        }));
        return;
      }

      const reqGen = getLiveSessionGen();
      verifyAbortRef.current?.abort();
      const controller = new AbortController();
      verifyAbortRef.current = controller;
      setVerifyingStepId(step.stepId);

      const evidenceRef = `founder-desk:${verdict.toLowerCase()}:${expectedResultId}`;
      const trimmedNotes = (reviewNotesByStepIdRef.current[step.stepId] ?? '').trim();

      try {
        await verifyStepApi(token, step.stepId, verdict, evidenceRef, {
          expectedResultId,
          ...(trimmedNotes.length > 0 ? { notes: trimmedNotes } : {}),
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        setReviewNotesByStepId((prev) => {
          if (!(step.stepId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[step.stepId];
          return next;
        });
        if (focusedReviewRef.current?.stepId === step.stepId) {
          setFocusedReview(null);
        }

        const okMessage =
          verdict === 'PASS'
            ? trimmedNotes.length > 0
              ? '已附说明确认该步骤验收通过。'
              : '已确认该步骤验收通过。'
            : verdict === 'RETRY'
              ? trimmedNotes.length > 0
                ? '已将修改意见发给 AI，正在按你的要求重新调整…'
                : '已退回该步骤重新处理。'
              : '已将该步骤标记为失败。';

        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'info', text: okMessage },
        }));

        invalidateTaskCache(taskId);
        await Promise.allSettled([
          loadUserDeliverables(taskId, { force: true }),
          refreshCore(reqGen),
        ]);
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err)) {
          markGuardStale(reqGen);
        }
        if (isConflictCasError(err)) {
          markGuardStale(reqGen);
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: {
              tone: 'warn',
              text: '该步骤的交付成果刚刚已更新，请先核对最新产出后再重新确认验收。',
            },
          }));
          invalidateTaskCache(taskId);
          void loadUserDeliverables(taskId, { force: true }).catch(() => undefined);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (verifyAbortRef.current === controller) {
          verifyAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setVerifyingStepId((curr) => (curr === step.stepId ? null : curr));
        }
      }
    },
    [
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadUserDeliverables,
      markGuardStale,
      refreshCore,
      token,
      verifyingStepId,
    ],
  );

  // Task lifecycle transitions domain (READY / COMPLETED / FAILED)
  const transitionTask = useCallback(
    async (
      taskId: string,
      targetStatus: 'READY' | 'COMPLETED' | 'FAILED',
      expectedVersion: number,
    ): Promise<void> => {
      if (!isGuardActive || taskActionBusyId !== null || token.trim().length === 0) {
        return;
      }

      const reqGen = getLiveSessionGen();
      transitionAbortRef.current?.abort();
      const controller = new AbortController();
      transitionAbortRef.current = controller;
      setTaskActionBusyId(taskId);

      const reason =
        targetStatus === 'READY'
          ? '创始人在对话工作区启动任务'
          : targetStatus === 'COMPLETED'
            ? '创始人在对话工作区确认结案'
            : '创始人在对话工作区终止任务';

      try {
        await transitionTaskApi(token, taskId, targetStatus, expectedVersion, {
          reason,
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        const okMessage =
          targetStatus === 'READY'
            ? '任务已启动，等待 AI 团队接单执行。'
            : targetStatus === 'COMPLETED'
              ? '任务已确认结案。'
              : '任务已终止。';
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'info', text: okMessage },
        }));
        if (activeThreadRef.current?.taskId === taskId) {
          activeThreadTaskStatusRef.current = targetStatus;
          setActiveThreadTaskStatus(targetStatus);
        }
        invalidateTaskCache(taskId);
        await Promise.allSettled([
          loadUserDeliverables(taskId, { force: true }),
          refreshCore(reqGen),
        ]);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: {
              tone: 'warn',
              text: isConflictCasError(err)
                ? '任务状态刚刚发生变化，已为你刷新最新进度。'
                : formatUserFacingError(err),
            },
          }));
          invalidateTaskCache(taskId);
          void loadUserDeliverables(taskId, { force: true }).catch(() => undefined);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (transitionAbortRef.current === controller) {
          transitionAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setTaskActionBusyId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadThreadList,
      loadUserDeliverables,
      markGuardStale,
      refreshCore,
      taskActionBusyId,
      token,
    ],
  );

  // Action approval domain (INV-2: strictly enforces evaluateApprovalEligibility + approvePendingActionByReviewRef)
  const approveAction = useCallback(
    async (approval: PendingApprovalDto, reviewRef: string): Promise<void> => {
      if (!isGuardActive || approvingId !== null || token.trim().length === 0) {
        return;
      }

      const evaluation = evaluateApprovalEligibility(approval, session);
      if (!evaluation.canApproveInConsole || reviewRef.trim().length === 0) {
        setApprovalFeedback({
          tone: 'warn',
          text: evaluation.reasonText ?? '当前不满足控制台批准条件，请刷新核实后再试。',
        });
        return;
      }

      const reqGen = getLiveSessionGen();
      approveAbortRef.current?.abort();
      const controller = new AbortController();
      approveAbortRef.current = controller;
      setApprovingId(approval.approvalId);
      setApprovalFeedback(null);

      try {
        await approvePendingActionByReviewRef(token, approval.approvalId, reviewRef, {
          reason: '创始人在对话工作区核对并批准执行',
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        setApprovalFeedback({ tone: 'info', text: '已批准执行该项受控外部操作。' });
        invalidateTaskCache(approval.taskId);
        await Promise.allSettled([
          loadUserDeliverables(approval.taskId, { force: true }),
          refreshCore(reqGen),
        ]);
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
          setApprovalFeedback({
            tone: 'warn',
            text: isConflictCasError(err)
              ? '该审批条款刚刚发生变更或已过期，已刷新最新审批信息，请重新核对。'
              : formatUserFacingError(err),
          });
          return;
        }
        setApprovalFeedback({ tone: 'warn', text: formatUserFacingError(err) });
      } finally {
        if (approveAbortRef.current === controller) {
          approveAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setApprovingId((curr) => (curr === approval.approvalId ? null : curr));
        }
      }
    },
    [
      approvingId,
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadUserDeliverables,
      markGuardStale,
      refreshCore,
      session,
      token,
    ],
  );

  // Task control domain: Pause / Resume / Cancel (independent controlAbortRef)
  const resolveTaskVersionForControl = useCallback(
    async (
      taskId: string,
      expectedVersionOverride: number | undefined,
      signal: AbortSignal,
    ): Promise<number | null> => {
      if (expectedVersionOverride !== undefined) {
        return expectedVersionOverride;
      }
      const existingOverviewTask = tasksByIdRef.current.get(taskId);
      if (existingOverviewTask !== undefined) {
        return existingOverviewTask.version;
      }
      const existingDeliv = userDeliverablesByTaskRef.current[taskId];
      if (existingDeliv !== undefined) {
        return existingDeliv.version;
      }
      const loaded = await loadUserDeliverables(taskId, { force: true, signal });
      return loaded?.version ?? null;
    },
    [loadUserDeliverables],
  );

  const pauseOrResumeTask = useCallback(
    async (
      taskId: string,
      action: 'pause' | 'resume',
      expectedVersionOverride?: number,
    ): Promise<void> => {
      if (!isGuardActive || taskActionBusyId !== null || token.trim().length === 0) {
        return;
      }

      const reqGen = getLiveSessionGen();
      controlAbortRef.current?.abort();
      const controller = new AbortController();
      controlAbortRef.current = controller;
      setTaskActionBusyId(taskId);

      try {
        const expectedVersion = await resolveTaskVersionForControl(
          taskId,
          expectedVersionOverride,
          controller.signal,
        );
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        if (expectedVersion === null) {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '未能获取最新任务状态，请刷新后重试。' },
          }));
          return;
        }

        if (action === 'pause') {
          await pauseTaskInDeskApi(
            token,
            taskId,
            {
              expectedVersion,
              reason: '创始人在对话工作区暂停任务',
              idempotencyKey: newIdempotencyKey(),
            },
            controller.signal,
          );
        } else {
          await resumeTaskInDeskApi(
            token,
            taskId,
            {
              expectedVersion,
              idempotencyKey: newIdempotencyKey(),
            },
            controller.signal,
          );
        }

        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: {
            tone: 'info',
            text:
              action === 'pause'
                ? '任务已暂停执行，你可随时点击「继续执行」恢复推进。'
                : '任务已恢复执行，AI 团队将继续按当前计划推进。',
          },
        }));

        invalidateTaskCache(taskId);
        await Promise.allSettled([
          loadUserDeliverables(taskId, { force: true }),
          refreshCore(reqGen),
        ]);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: {
              tone: 'warn',
              text: isConflictCasError(err)
                ? '任务状态刚刚发生了变化，已为你刷新最新进度。'
                : formatUserFacingError(err),
            },
          }));
          invalidateTaskCache(taskId);
          void loadUserDeliverables(taskId, { force: true }).catch(() => undefined);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (controlAbortRef.current === controller) {
          controlAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setTaskActionBusyId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadThreadList,
      loadUserDeliverables,
      markGuardStale,
      refreshCore,
      resolveTaskVersionForControl,
      taskActionBusyId,
      token,
    ],
  );

  const cancelTask = useCallback(
    async (
      taskId: string,
      expectedVersionOverride?: number,
      reasonOverride?: string,
    ): Promise<void> => {
      if (!isGuardActive || taskActionBusyId !== null || token.trim().length === 0) {
        return;
      }

      const reqGen = getLiveSessionGen();
      controlAbortRef.current?.abort();
      const controller = new AbortController();
      controlAbortRef.current = controller;
      setTaskActionBusyId(taskId);

      const trimmedReason =
        (reasonOverride ?? '').trim().length > 0
          ? (reasonOverride ?? '').trim()
          : '创始人在对话工作区取消任务';

      try {
        const expectedVersion = await resolveTaskVersionForControl(
          taskId,
          expectedVersionOverride,
          controller.signal,
        );
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        if (expectedVersion === null) {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '未能获取最新任务状态，请刷新后重试。' },
          }));
          return;
        }

        const receipt = await cancelTaskInDeskApi(
          token,
          taskId,
          {
            expectedVersion,
            reason: trimmedReason,
            idempotencyKey: newIdempotencyKey(),
          },
          controller.signal,
        );

        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        setCancelReceiptByTask((prev) => ({
          ...prev,
          [taskId]: receipt,
        }));
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: {
            tone: 'info',
            text: '任务已取消，下方已如实展示中止步骤与保留成果回执。',
          },
        }));
        if (activeThreadRef.current?.taskId === taskId) {
          activeThreadTaskStatusRef.current = 'CANCELLED';
          setActiveThreadTaskStatus('CANCELLED');
        }

        invalidateTaskCache(taskId);
        await Promise.allSettled([
          loadUserDeliverables(taskId, { force: true }),
          refreshCore(reqGen),
        ]);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: {
              tone: 'warn',
              text: isConflictCasError(err)
                ? '任务状态刚刚发生了变化，已为你刷新最新进度。'
                : formatUserFacingError(err),
            },
          }));
          invalidateTaskCache(taskId);
          void loadUserDeliverables(taskId, { force: true }).catch(() => undefined);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (controlAbortRef.current === controller) {
          controlAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setTaskActionBusyId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadThreadList,
      loadUserDeliverables,
      markGuardStale,
      refreshCore,
      resolveTaskVersionForControl,
      taskActionBusyId,
      token,
    ],
  );

  // Clarification domain (INV-1: human-only reply form; graceful 403/404 inline denial without logout)
  const answerClarification = useCallback(
    async (clarification: OpenClarificationDto): Promise<void> => {
      if (
        answeringClarificationId !== null ||
        !isGuardActive ||
        session === null ||
        session.kind !== 'human' ||
        token.trim().length === 0
      ) {
        return;
      }

      const rawAnswer = (
        clarificationDraftByIdRef.current[clarification.clarificationId] ?? ''
      ).trim();
      const shouldAttachPending =
        clarificationAttachReadyByIdRef.current[clarification.clarificationId] !== false;
      const readyUploadsToAttach = shouldAttachPending
        ? pendingUploadsRef.current.filter(
            (item) => item.status === 'ready' && item.attachment !== null,
          )
        : [];
      const attachmentIds = readyUploadsToAttach
        .map((item) => item.attachment?.attachmentId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);

      if (rawAnswer.length === 0 && attachmentIds.length === 0) {
        setClarificationErrorById((prev) => ({
          ...prev,
          [clarification.clarificationId]: '请输入补充说明，或先在输入框上传所需材料后再提交。',
        }));
        return;
      }

      const reqGen = getLiveSessionGen();
      const effectiveAnswer =
        rawAnswer.length > 0 ? rawAnswer : '已上传所需补充材料，请结合附件继续执行。';

      clarifyAbortRef.current?.abort();
      const controller = new AbortController();
      clarifyAbortRef.current = controller;

      setAnsweringClarificationId(clarification.clarificationId);
      setClarificationErrorById((prev) => {
        if (!(clarification.clarificationId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[clarification.clarificationId];
        return next;
      });

      try {
        await answerClarificationApi(
          token,
          clarification.clarificationId,
          {
            answerText: effectiveAnswer,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
            idempotencyKey: newIdempotencyKey(),
          },
          controller.signal,
        );

        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }

        setClarificationDraftById((prev) => {
          if (!(clarification.clarificationId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[clarification.clarificationId];
          return next;
        });

        if (readyUploadsToAttach.length > 0) {
          const sentLocalIds = new Set(readyUploadsToAttach.map((item) => item.localId));
          for (const item of readyUploadsToAttach) {
            if (item.previewUrl !== null) {
              URL.revokeObjectURL(item.previewUrl);
            }
          }
          setPendingUploads((prev) => {
            const next = prev.filter((item) => !sentLocalIds.has(item.localId));
            pendingUploadsRef.current = next;
            return next;
          });
        }

        setTaskNoticeByTask((prev) => ({
          ...prev,
          [clarification.taskId]: {
            tone: 'info',
            text: `已提交对「${clarification.stepTitle}」的补充信息，AI 正在恢复继续执行。`,
          },
        }));

        invalidateTaskCache(clarification.taskId);
        await Promise.allSettled([
          loadUserDeliverables(clarification.taskId, { force: true }),
          refreshCore(reqGen),
        ]);
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted) {
          return;
        }
        void loadThreadList(threadSearchQueryRef.current, 0, false);

        if (
          activeThreadRef.current?.kind === 'task' &&
          activeThreadRef.current.taskId === clarification.taskId
        ) {
          void openThreadById(activeThreadRef.current.threadId, {
            silent: true,
            preserveUploads: true,
            syncUrl: 'none',
          });
        }
      } catch (err: unknown) {
        if (reqGen !== getLiveSessionGen() || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err) || isConflictCasError(err)) {
          markGuardStale(reqGen);
        }
        if (isConflictCasError(err)) {
          invalidateTaskCache(clarification.taskId);
          void loadUserDeliverables(clarification.taskId, { force: true }).catch(() => undefined);
        }
        const message = isPermissionDeniedError(err)
          ? '当前账号无权提交该任务的澄清答复（需要任务创建者、负责人或被授权人工成员权限）。'
          : formatUserFacingError(err);
        setClarificationErrorById((prev) => ({
          ...prev,
          [clarification.clarificationId]: message,
        }));
      } finally {
        if (clarifyAbortRef.current === controller) {
          clarifyAbortRef.current = null;
        }
        if (reqGen === getLiveSessionGen()) {
          setAnsweringClarificationId((curr) =>
            curr === clarification.clarificationId ? null : curr,
          );
        }
      }
    },
    [
      answeringClarificationId,
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardActive,
      loadThreadList,
      loadUserDeliverables,
      markGuardStale,
      openThreadById,
      refreshCore,
      session,
      token,
    ],
  );

  // Review discussion & feedback filling helpers
  const startReviewDiscussion = useCallback(
    (taskId: string, taskTitle: string, step: TaskDeliverableStepUserDto): void => {
      setFocusedReview({
        taskId,
        taskTitle,
        stepId: step.stepId,
        stepTitle: step.title,
      });
      if (canUseDesk && activeThreadRef.current?.taskId !== taskId) {
        void openTaskThread(taskId, null, { syncUrl: 'push' });
      }
    },
    [canUseDesk, openTaskThread],
  );

  const fillReviewNotesFromTurn = useCallback(
    (turn: ChatTurnItem, target: { readonly taskId: string; readonly stepId: string }): void => {
      const concise = turn.content.trim().slice(0, 2000);
      if (concise.length === 0) {
        return;
      }
      setReviewNotesByStepId((prev) => ({
        ...prev,
        [target.stepId]: concise,
      }));
      setFilledFeedbackTurnId(turn.id);
      if (filledFeedbackTimerRef.current !== null) {
        window.clearTimeout(filledFeedbackTimerRef.current);
      }
      filledFeedbackTimerRef.current = window.setTimeout(() => {
        setFilledFeedbackTurnId((curr) => (curr === turn.id ? null : curr));
        filledFeedbackTimerRef.current = null;
      }, 2200);
    },
    [],
  );

  const setReviewNoteForStep = useCallback((stepId: string, text: string): void => {
    setReviewNotesByStepId((prev) => ({
      ...prev,
      [stepId]: text,
    }));
  }, []);

  const setClarificationDraft = useCallback((clarificationId: string, text: string): void => {
    setClarificationDraftById((prev) => ({
      ...prev,
      [clarificationId]: text,
    }));
  }, []);

  const setClarificationAttachReady = useCallback(
    (clarificationId: string, attach: boolean): void => {
      setClarificationAttachReadyById((prev) => ({
        ...prev,
        [clarificationId]: attach,
      }));
    },
    [],
  );

  const dismissChatError = useCallback((): void => {
    setChatError(null);
  }, []);

  const resolveStepDisplayName = useCallback(
    (taskId: string | null | undefined, stepKey: string): string => {
      if (taskId === null || taskId === undefined) {
        return stepKey;
      }
      const task = tasksByIdRef.current.get(taskId) ?? taskDetailsByTask[taskId];
      const matched = task?.steps.find((s) => s.stepKey === stepKey);
      if (matched !== undefined && matched.title.trim().length > 0) {
        return matched.title;
      }
      return stepKey;
    },
    [taskDetailsByTask],
  );

  const openTaskDetailPage = useCallback(
    (taskId: string): void => {
      navigate({ space: 'workspace', page: 'task-detail', taskId });
    },
    [navigate],
  );

  const openApprovalsPage = useCallback((): void => {
    navigate({ space: 'workspace', page: 'approvals' });
  }, [navigate]);

  const openTasksPage = useCallback((): void => {
    navigate({ space: 'workspace', page: 'tasks' });
  }, [navigate]);

  const getDeliverablesForTask = useCallback(
    (taskId: string): TaskDeliverablesUserDto | undefined => userDeliverablesByTask[taskId],
    [userDeliverablesByTask],
  );

  const hasPreservedHomeHandoff = useMemo<boolean>(() => {
    if (preservedHomeHandoff === null) {
      return false;
    }
    if (activeThread === null) {
      return true;
    }
    if (activeThread.kind !== 'inbox') {
      return false;
    }
    return (
      preservedHomeHandoff.threadId === null ||
      preservedHomeHandoff.threadId === activeThread.threadId
    );
  }, [activeThread, preservedHomeHandoff]);

  const preservedHandoffAttachments = useMemo<readonly PreservedHomeHandoffAttachment[]>(() => {
    if (!hasPreservedHomeHandoff || preservedHomeHandoff === null) {
      return [];
    }
    const dtoMap = new Map<string, MediaAttachmentPublicDto>();
    for (const att of threadAttachments) {
      dtoMap.set(att.attachmentId, att);
    }
    return preservedHomeHandoff.attachmentIds.map((attachmentId) => {
      const matched = dtoMap.get(attachmentId);
      return {
        attachmentId,
        filename: matched?.filename ?? `工作台附件 (${attachmentId.slice(0, 8)})`,
        mediaKind: matched?.mediaKind ?? null,
        byteLength: matched?.byteLength ?? null,
      };
    });
  }, [hasPreservedHomeHandoff, preservedHomeHandoff, threadAttachments]);

  const removePreservedHandoffAttachment = useCallback((attachmentId: string): void => {
    const curr = preservedHomeHandoffRef.current;
    if (curr === null) {
      return;
    }
    const nextIds = curr.attachmentIds.filter((id) => id !== attachmentId);
    if (nextIds.length === 0 && composerTextRef.current.trim().length === 0) {
      removeHomeDraftStorageKey(curr.storageKey);
      preservedHomeHandoffRef.current = null;
      setPreservedHomeHandoff(null);
      return;
    }
    const updated: PreservedHomeHandoff = {
      ...curr,
      attachmentIds: nextIds,
    };
    persistUpdatedHomeDraftAttachments(curr, nextIds);
    preservedHomeHandoffRef.current = updated;
    setPreservedHomeHandoff(updated);
  }, []);

  const discardPreservedHomeHandoff = useCallback((): void => {
    const curr = preservedHomeHandoffRef.current;
    if (curr !== null) {
      removeHomeDraftStorageKey(curr.storageKey);
      if (curr.threadId !== null) {
        draftTextByThreadRef.current.delete(curr.threadId);
      }
      preservedHomeHandoffRef.current = null;
      setPreservedHomeHandoff(null);
    }
    draftTextByThreadRef.current.delete(INBOX_DRAFT_FALLBACK_KEY);
    const inboxId = inboxThreadRef.current?.threadId;
    if (inboxId !== undefined) {
      draftTextByThreadRef.current.delete(inboxId);
    }
    if (activeThreadRef.current === null || activeThreadRef.current.kind === 'inbox') {
      setComposerTextForActiveThread('');
    }
  }, [setComposerTextForActiveThread]);

  const retryPreservedHomeHandoff = useCallback((): void => {
    const handoff = preservedHomeHandoffRef.current;
    if (handoff === null) {
      return;
    }
    void sendChatRef.current(composerTextRef.current, {
      ...(handoff.intensity !== null ? { intensityOverride: handoff.intensity } : {}),
    });
  }, []);

  const hasUploadingAttachments = pendingUploads.some((item) => item.status === 'uploading');
  const readyUploadCount = pendingUploads.filter(
    (item) => item.status === 'ready' && item.attachment !== null,
  ).length;
  const canSendMessage =
    canUseDesk &&
    isGuardActive &&
    !sendingChat &&
    retryingPendingId === null &&
    !hasUploadingAttachments &&
    (composerText.trim().length > 0 ||
      readyUploadCount > 0 ||
      preservedHandoffAttachments.length > 0);

  const pendingSendsByThread = useMemo<Readonly<Record<string, readonly PendingChatSend[]>>>(() => {
    const mapped: Record<string, readonly PendingChatSend[]> = {};
    for (const [threadId, entries] of Object.entries(pendingChatSendsByThread)) {
      if (entries.length === 0) {
        continue;
      }
      mapped[threadId] = entries.map((entry) => ({
        sessionGen: entry.sessionGen,
        threadId: entry.threadId,
        requestId: entry.requestId,
        optimisticTurnId: entry.optimisticTurnId,
        body: toFrozenChatBody(entry.body),
        draftText: entry.draftText,
        attachmentIds: entry.attachmentIds,
        createdAtIso: entry.createdAtIso,
        errorMessage: entry.errorMessage,
        serverProcessing: entry.serverProcessing,
      }));
    }
    return mapped;
  }, [pendingChatSendsByThread]);

  const activePendingSends = useMemo<readonly PendingChatSend[]>(() => {
    if (activeThread === null) {
      return [];
    }
    const rawEntries = pendingChatSendsByThread[activeThread.threadId] ?? [];
    const unresolvedIds = new Set(
      rawEntries.filter((item) => item.status === 'unresolved').map((item) => item.requestId),
    );
    if (unresolvedIds.size === 0) {
      return [];
    }
    return (pendingSendsByThread[activeThread.threadId] ?? []).filter((item) =>
      unresolvedIds.has(item.requestId),
    );
  }, [activeThread, pendingChatSendsByThread, pendingSendsByThread]);

  const activePendingChatSend = activePendingSends[0] ?? null;

  const lastAssistantTurnId = useMemo<string | null>(() => {
    for (let i = chatTurns.length - 1; i >= 0; i -= 1) {
      const turn = chatTurns[i];
      if (turn !== undefined && turn.role === 'assistant') {
        return turn.id;
      }
    }
    return null;
  }, [chatTurns]);

  const effectiveActiveTaskStatus = activeTask?.status ?? activeThreadTaskStatus;
  const isCompletedTaskThread =
    activeThread?.kind === 'task' &&
    (effectiveActiveTaskStatus === 'COMPLETED' || effectiveActiveTaskStatus === 'SUCCEEDED');

  const activeTaskNotice = activeTaskId !== null ? (taskNoticeByTask[activeTaskId] ?? null) : null;
  const activeCancelReceipt =
    activeTaskId !== null ? (cancelReceiptByTask[activeTaskId] ?? null) : null;

  const refreshCoreWithGen = useCallback(
    (expectedSessionGen?: number): Promise<void> =>
      refreshCore(expectedSessionGen ?? getLiveSessionGen()),
    [getLiveSessionGen, refreshCore],
  );

  return {
    session,
    canUseDesk,
    guardState,
    guardStale,
    isGuardActive,
    guardBlockedReason,
    refreshCore: refreshCoreWithGen,

    inboxThread,
    activeThread,
    activeThreadTaskStatus,
    activeThreadTaskBusinessStatus,
    taskThreads,
    totalTaskThreads,
    hasMoreTaskThreads,
    threadSearchQuery,
    loadingThreadList,
    loadingMoreThreads,
    threadListError,
    loadingThread,
    threadLoadFailure,
    archivingInbox,

    chatTurns,
    threadAttachments,
    sendingChat,
    retryingPendingId,
    chatError,
    activePendingSends,
    activePendingChatSend,
    pendingSendsByThread,
    lastAssistantTurnId,
    isCompletedTaskThread,

    composerText,
    setComposerText: setComposerTextForActiveThread,
    preferredIntensity,
    setPreferredIntensity: handleSetPreferredIntensity,
    pendingUploads,
    hasPreservedHomeHandoff,
    preservedHandoffAttachments,
    pendingTaskRevisionDraft,
    isDragOver,
    focusedReview,
    setFocusedReview,
    hasUploadingAttachments,
    readyUploadCount,
    canSendMessage,
    proposalCandidateAttachmentIds,

    tasks,
    tasksById,
    activeTaskId,
    activeTask,
    activeDeliverables,
    loadingActiveDeliverables: effectiveLoadingActiveDeliverables,
    activeDeliverablesError,
    activeTaskApprovals,
    allPendingApprovals: approvals,
    activeTaskNotice,
    activeCancelReceipt,

    confirmingProposalId,
    draftErrorByProposal,
    replanningTurnId,
    appliedReplanByTurnId,
    replanErrorByTurnId,
    staleReplanByTurnId,
    verifyingStepId,
    taskActionBusyId,
    approvingId,
    approvalFeedback,
    reviewNotesByStepId,
    filledFeedbackTurnId,
    clarificationDraftById,
    clarificationAttachReadyById,
    answeringClarificationId,
    clarificationErrorById,

    handleThreadSearchChange,
    reloadThreadList,
    loadMoreThreads,
    selectInboxThread,
    selectThreadById,
    selectTaskThread,
    retryThreadLoad,
    startNewInboxThread,

    sendChat,
    retryPendingChatSend,
    reconcileAndRetryPendingSend: retryPendingChatSend,
    discardPendingChatSend,
    dismissChatError,
    removePreservedHandoffAttachment,
    discardPreservedHomeHandoff,
    retryPreservedHomeHandoff,
    retryPendingTaskRevisionDraft,
    discardPendingTaskRevisionDraft,

    enqueueFilesForUpload,
    handleFileInputChange,
    handleRemovePendingUpload,
    handleRetryPendingUpload,
    handleComposerDragEnter,
    handleComposerDragOver,
    handleComposerDragLeave,
    handleComposerDrop,
    handleComposerPaste,

    updateProposalDraft,
    confirmProposal,
    retryProposalDispatch,
    applyPlanRevision,
    requestFreshRevisionPreview,
    requestAlternativeProposal,

    startReviewDiscussion,
    fillReviewNotesFromTurn,
    setReviewNoteForStep,
    verifyStep,
    transitionTask,
    approveAction,
    pauseOrResumeTask,
    cancelTask,
    setClarificationDraft,
    setClarificationAttachReady,
    answerClarification,

    refreshActiveTaskContext,
    resolveStepDisplayName,
    openTaskDetailPage,
    openApprovalsPage,
    openTasksPage,
    getDeliverablesForTask,
  };
}
