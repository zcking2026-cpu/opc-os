import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react';
import {
  OpcApiError,
  answerClarificationApi,
  approvePendingActionByReviewRef,
  cancelTaskInDeskApi,
  createOrOpenFounderThreadApi,
  dispatchProposalInThreadApi,
  fetchTaskDeliverablesUser,
  fetchThreadMessagesApi,
  formatUserFacingError,
  issueMediaStreamTicketApi,
  listFounderThreadsApi,
  newIdempotencyKey,
  pauseTaskInDeskApi,
  replanTaskInDeskApi,
  resumeTaskInDeskApi,
  sendFounderDeskChatApi,
  transitionTaskApi,
  uploadFounderAttachmentApi,
  verifyStepApi,
  type AcceptanceCheckDto,
  type ApprovalBusinessPreviewDto,
  type CancelExternalActionItemDto,
  type CancelTaskInDeskResponseDto,
  type CapabilityBlockerDto,
  type DeliverableSourceDto,
  type FounderDeskChatMessageDto,
  type FounderDeskChatMode,
  type FounderDeskReferencedTaskDto,
  type FounderTaskThreadItemDto,
  type FounderThreadMessageDto,
  type FounderThreadSummaryDto,
  type MediaAttachmentPublicDto,
  type MediaStreamTicketDto,
  type OpenClarificationDto,
  type PendingApprovalDto,
  type PlanRevisionProposalDto,
  type ProposalIntensity,
  type PublicDispatchSnapshotDto,
  type PublicProposalDto,
  type SessionIdentityDto,
  type StepReviewStatus,
  type TaskControlSuggestionDto,
  type TaskDeliverableStepUserDto,
  type TaskDeliverablesUserDto,
  type TaskDto,
} from '../api';
import { MarkdownView } from './MarkdownView';

export interface FounderWorkspaceProps {
  readonly token: string;
  readonly connectionGen: number;
  readonly connectionGenRef: RefObject<number>;
  readonly session: SessionIdentityDto | null;
  readonly companyStopped: boolean;
  readonly tasks: readonly TaskDto[];
  readonly approvals: readonly PendingApprovalDto[];
  readonly overviewEventSeq?: string;
  readonly overviewRefreshSeq?: number;
  readonly onRefreshOverview: () => Promise<void>;
  readonly onUnauthorized: (gen: number) => void;
}

interface EditableProposalStep {
  readonly title: string;
  readonly intensity?: ProposalIntensity;
  readonly dependsOnStepIndexes: readonly number[];
}

interface EditableProposalDraft {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteriaText: string;
  readonly orgName: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly EditableProposalStep[];
}

interface FocusedReviewTarget {
  readonly taskId: string;
  readonly taskTitle: string;
  readonly stepId: string;
  readonly stepTitle: string;
}

interface ChatTurnItem {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtIso: string;
  readonly mode?: FounderDeskChatMode;
  readonly followUpQuestions?: readonly string[];
  readonly proposalId?: string;
  readonly draft?: EditableProposalDraft;
  readonly dispatch?: PublicDispatchSnapshotDto;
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

interface AppliedReplanState {
  readonly planVersion: number;
  readonly invalidatedApprovalsCount: number;
}

interface PendingUploadItem {
  readonly localId: string;
  readonly file: File;
  readonly filename: string;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly previewUrl: string | null;
  readonly status: 'uploading' | 'ready' | 'error';
  readonly progress: number;
  readonly attachment: MediaAttachmentPublicDto | null;
  readonly errorMessage: string | null;
}

type TaskFilterMode = 'all' | 'review' | 'active' | 'completed';

const QUICK_STARTERS: readonly string[] = [
  '我想交办一个新需求',
  '帮我看看目前所有任务的进度',
  '有哪些成果正在等我验收？',
];

const COMPLETED_TASK_QUICK_STARTERS: readonly string[] = [
  '请帮我总结这项任务的最终核心结论',
  '基于这份成果，帮我规划下一阶段的跟进任务',
];

const INTENSITY_LABELS: Readonly<Record<ProposalIntensity, string>> = {
  light: '轻量快速',
  standard: '标准均衡',
  deep: '深度分析',
};

const COMPOSER_ACCEPT_ATTR =
  'image/*,video/*,audio/*,.pdf,.doc,.docx,.txt,.md,.csv,.json,.zip';

const THREAD_PAGE_SIZE = 50;

function isAbortException(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function getActiveThreadStorageKey(session: SessionIdentityDto): string {
  return `opc_desk_active_thread::${session.companyId}::${session.principalId}`;
}

function isSafeMediaUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  return trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed);
}

function isTicketFresh(ticket: MediaStreamTicketDto | null): ticket is MediaStreamTicketDto {
  if (ticket === null) {
    return false;
  }
  const expMs = Date.parse(ticket.expiresAtIso);
  if (Number.isNaN(expMs)) {
    return true;
  }
  return Date.now() < expMs - 10_000;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getMediaKindLabel(kind: MediaAttachmentPublicDto['mediaKind']): string {
  switch (kind) {
    case 'image':
      return '图片';
    case 'video':
      return '视频';
    case 'audio':
      return '音频';
    case 'document':
      return '文档';
    default:
      return '文件';
  }
}

function isPdfAttachment(attachment: MediaAttachmentPublicDto): boolean {
  return (
    attachment.mimeType.toLowerCase() === 'application/pdf' ||
    attachment.filename.toLowerCase().endsWith('.pdf')
  );
}

function buildDraftFromProposal(proposal: PublicProposalDto): EditableProposalDraft {
  return {
    title: proposal.title,
    goal: proposal.goal,
    acceptanceCriteriaText: proposal.acceptanceCriteria.join('\n'),
    orgName: proposal.orgName,
    intensity: proposal.intensity,
    steps: proposal.steps.map((step) => ({
      title: step.title,
      intensity: step.intensity,
      dependsOnStepIndexes: [...step.dependsOnStepIndexes],
    })),
  };
}

function toPublicProposal(proposal: {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly orgName: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly {
    readonly title: string;
    readonly intensity: ProposalIntensity;
    readonly dependsOnStepIndexes: readonly number[];
  }[];
}): PublicProposalDto {
  return {
    title: proposal.title,
    goal: proposal.goal,
    acceptanceCriteria: [...proposal.acceptanceCriteria],
    orgName: proposal.orgName,
    intensity: proposal.intensity,
    steps: proposal.steps.map((step) => ({
      title: step.title,
      intensity: step.intensity,
      dependsOnStepIndexes: [...step.dependsOnStepIndexes],
    })),
  };
}

function getCapabilityBlockerAlternatives(blocker: CapabilityBlockerDto): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (val: string | undefined): void => {
    if (val === undefined) {
      return;
    }
    const trimmed = val.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  };
  if (Array.isArray(blocker.alternatives)) {
    for (const alt of blocker.alternatives) {
      if (typeof alt === 'string') {
        push(alt);
      }
    }
  }
  push(blocker.alternative);
  return result;
}

function mergeCapabilityBlockers(
  ...lists: readonly (readonly CapabilityBlockerDto[] | undefined)[]
): readonly CapabilityBlockerDto[] {
  const merged: CapabilityBlockerDto[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list) {
      const key = `${item.capability}::${item.reason}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
  }
  return merged;
}

function isProposalTurnBlocked(
  turn: Pick<ChatTurnItem, 'canDispatch' | 'capabilityBlockers'>,
): boolean {
  return (
    turn.canDispatch === false ||
    (turn.capabilityBlockers !== undefined && turn.capabilityBlockers.length > 0)
  );
}

function hasValidRevisionBaseVersions(
  rev: PlanRevisionProposalDto,
): rev is PlanRevisionProposalDto & {
  readonly baseTaskVersion: number;
  readonly basePlanVersion: number;
} {
  return (
    typeof rev.baseTaskVersion === 'number' &&
    Number.isInteger(rev.baseTaskVersion) &&
    rev.baseTaskVersion > 0 &&
    typeof rev.basePlanVersion === 'number' &&
    Number.isInteger(rev.basePlanVersion) &&
    rev.basePlanVersion > 0
  );
}

function resolveRevisionTargetTaskId(
  rev: PlanRevisionProposalDto,
  turnFocusTaskId: string | undefined,
  activeThreadTaskId: string | null,
  selectedTaskId: string | null,
): string | null {
  if (rev.targetTaskId !== undefined && rev.targetTaskId.trim().length > 0) {
    return rev.targetTaskId.trim();
  }
  if (turnFocusTaskId !== undefined && turnFocusTaskId.trim().length > 0) {
    return turnFocusTaskId.trim();
  }
  if (activeThreadTaskId !== null && activeThreadTaskId.trim().length > 0) {
    return activeThreadTaskId.trim();
  }
  if (selectedTaskId !== null && selectedTaskId.trim().length > 0) {
    return selectedTaskId.trim();
  }
  return null;
}

function mapThreadMessageToTurn(msg: FounderThreadMessageDto): ChatTurnItem {
  const draft = msg.proposal !== undefined ? buildDraftFromProposal(msg.proposal) : undefined;
  const mergedBlockers = mergeCapabilityBlockers(
    msg.capabilityBlockers,
    msg.proposal?.capabilityBlockers,
  );
  const resolvedCanDispatch =
    msg.proposal?.canDispatch === false || msg.canDispatch === false
      ? false
      : (msg.proposal?.canDispatch ?? msg.canDispatch);

  return {
    id: msg.messageId,
    role: msg.role,
    content: msg.content,
    createdAtIso: msg.createdAtIso,
    ...(msg.mode !== undefined ? { mode: msg.mode } : {}),
    ...(msg.followUpQuestions !== undefined && msg.followUpQuestions.length > 0
      ? { followUpQuestions: [...msg.followUpQuestions] }
      : {}),
    ...(msg.proposalId !== undefined ? { proposalId: msg.proposalId } : {}),
    ...(draft !== undefined ? { draft } : {}),
    ...(msg.dispatch !== undefined ? { dispatch: msg.dispatch } : {}),
    ...(msg.referencedTasks !== undefined && msg.referencedTasks.length > 0
      ? { referencedTasks: [...msg.referencedTasks] }
      : {}),
    ...(msg.degraded === true ? { degraded: true } : {}),
    ...(msg.focusTaskId !== undefined ? { focusTaskId: msg.focusTaskId } : {}),
    ...(msg.focusStepId !== undefined ? { focusStepId: msg.focusStepId } : {}),
    ...(msg.focusStepTitle !== undefined ? { focusStepTitle: msg.focusStepTitle } : {}),
    ...(msg.planRevision !== undefined && msg.planRevision !== null
      ? { planRevision: msg.planRevision }
      : {}),
    ...(resolvedCanDispatch !== undefined ? { canDispatch: resolvedCanDispatch } : {}),
    ...(mergedBlockers.length > 0 ? { capabilityBlockers: mergedBlockers } : {}),
    ...(msg.taskControlSuggestion !== undefined && msg.taskControlSuggestion !== null
      ? { taskControlSuggestion: msg.taskControlSuggestion }
      : {}),
    ...(msg.clarificationAnsweredId !== undefined && msg.clarificationAnsweredId !== null
      ? { clarificationAnsweredId: msg.clarificationAnsweredId }
      : {}),
    attachments: [...msg.attachments],
  };
}

function mergeAttachmentsUnique(
  base: readonly MediaAttachmentPublicDto[],
  extra: readonly MediaAttachmentPublicDto[],
): readonly MediaAttachmentPublicDto[] {
  const seen = new Set<string>();
  const merged: MediaAttachmentPublicDto[] = [];
  for (const item of base) {
    if (!seen.has(item.attachmentId)) {
      seen.add(item.attachmentId);
      merged.push(item);
    }
  }
  for (const item of extra) {
    if (!seen.has(item.attachmentId)) {
      seen.add(item.attachmentId);
      merged.push(item);
    }
  }
  return merged;
}

function formatChineseTime(iso: string | null): string {
  if (iso === null || iso.trim().length === 0) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function taskNeedsFounderReview(task: TaskDto): boolean {
  return (
    task.status === 'VERIFYING' ||
    (task.status === 'ACTIVE' && task.steps.some((step) => step.status === 'VERIFYING'))
  );
}

function getTaskStatusBadge(
  status: string | null,
  options?: { readonly needsReview?: boolean; readonly businessStatus?: string | null },
): {
  readonly label: string;
  readonly pillClass: string;
} {
  if (options?.needsReview) {
    return { label: '待你验收', pillClass: 'pill-amber' };
  }
  const customBiz = options?.businessStatus;
  switch (status) {
    case 'VERIFYING':
      return { label: '待你验收', pillClass: 'pill-amber' };
    case 'DRAFT':
      return { label: '草稿', pillClass: 'pill-muted' };
    case 'READY':
      return { label: '等待开始', pillClass: 'pill-sky' };
    case 'ACTIVE':
      return { label: '处理中', pillClass: 'pill-sky' };
    case 'COMPLETED':
      return { label: '已完成', pillClass: 'pill-emerald' };
    case 'FAILED':
      return { label: '已失败', pillClass: 'pill-crimson' };
    case 'CANCELLED':
      return { label: '已取消', pillClass: 'pill-muted' };
    default:
      if (customBiz !== undefined && customBiz !== null && /[\u4e00-\u9fa5]/.test(customBiz)) {
        return { label: customBiz, pillClass: 'pill-sky' };
      }
      return { label: '处理中', pillClass: 'pill-sky' };
  }
}

function getTaskBusinessBadge(task: TaskDto): {
  readonly label: string;
  readonly pillClass: string;
} {
  return getTaskStatusBadge(task.status, { needsReview: taskNeedsFounderReview(task) });
}

function getDispatchedCardBadge(status: string | null): {
  readonly label: string;
  readonly pillClass: string;
} {
  switch (status) {
    case 'READY':
      return { label: '已派发，等待 AI 接单', pillClass: 'pill-sky' };
    case 'ACTIVE':
      return { label: '处理中', pillClass: 'pill-sky' };
    case 'VERIFYING':
      return { label: '待你验收', pillClass: 'pill-amber' };
    case 'COMPLETED':
      return { label: '已完成', pillClass: 'pill-emerald' };
    case 'FAILED':
      return { label: '已失败', pillClass: 'pill-crimson' };
    case 'CANCELLED':
      return { label: '已取消', pillClass: 'pill-muted' };
    default:
      return { label: '已派发，等待 AI 接单', pillClass: 'pill-sky' };
  }
}

function getStepBusinessBadge(step: TaskDeliverableStepUserDto): {
  readonly label: string;
  readonly pillClass: string;
} {
  const reviewStatus: StepReviewStatus = step.reviewStatus;
  if (reviewStatus === 'PENDING_REVIEW') {
    return { label: '待你验收', pillClass: 'pill-amber' };
  }
  if (reviewStatus === 'APPROVED') {
    return { label: '已验收通过', pillClass: 'pill-emerald' };
  }
  if (reviewStatus === 'NEEDS_REWORK') {
    return { label: '已退回重做', pillClass: 'pill-sky' };
  }
  if (reviewStatus === 'FAILED') {
    return { label: '执行失败', pillClass: 'pill-crimson' };
  }
  if (step.businessStatus.trim().length > 0 && /[\u4e00-\u9fa5]/.test(step.businessStatus)) {
    const pillClass =
      step.status === 'SUCCEEDED'
        ? 'pill-emerald'
        : step.status === 'FAILED'
          ? 'pill-crimson'
          : step.status === 'VERIFYING'
            ? 'pill-amber'
            : step.status === 'RUNNING' || step.status === 'CLAIMED'
              ? 'pill-sky'
              : 'pill-muted';
    return { label: step.businessStatus, pillClass };
  }
  switch (step.status) {
    case 'SUCCEEDED':
      return { label: '已完成', pillClass: 'pill-emerald' };
    case 'FAILED':
      return { label: '已失败', pillClass: 'pill-crimson' };
    case 'RUNNING':
    case 'CLAIMED':
      return { label: '处理中', pillClass: 'pill-sky' };
    case 'VERIFYING':
      return { label: '待你验收', pillClass: 'pill-amber' };
    case 'PENDING':
    case 'READY':
      return { label: '等待开始', pillClass: 'pill-muted' };
    default:
      return { label: '等待开始', pillClass: 'pill-muted' };
  }
}

function formatUnavailableDeliverableMessage(reason: string): string {
  switch (reason) {
    case 'unverified_provenance':
      return '该成果暂未通过可信来源校验，当前不展示正文内容。';
    case 'artifact_missing':
    case 'read_failed':
      return '成果正文暂时无法读取，请稍后刷新查看。';
    case 'no_artifact':
      return '该步骤未生成附加正文，请查看上方成果摘要。';
    default:
      return '成果正文暂不可预览，请参考摘要或稍后刷新。';
  }
}

function mapReferencedStatusPill(status: string): string {
  switch (status) {
    case 'VERIFYING':
      return 'pill-amber';
    case 'COMPLETED':
      return 'pill-emerald';
    case 'FAILED':
      return 'pill-crimson';
    case 'READY':
    case 'ACTIVE':
      return 'pill-sky';
    default:
      return 'pill-muted';
  }
}

function buildTaskFingerprint(task: TaskDto | undefined): string {
  if (task === undefined) {
    return '';
  }
  const stepsPart = task.steps.map((s) => `${s.stepId}:${s.status}:${s.version}`).join(',');
  return `${task.taskId}|${task.status}|${task.version}|${task.planVersion ?? 1}|${task.paused === true ? '1' : '0'}|${task.blockedReason ?? ''}|${task.updatedAt}|${stepsPart}`;
}

function isTerminalTaskStatus(status: string | null | undefined): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED';
}

function formatSourceKindBadge(kind: DeliverableSourceDto['kind']): {
  readonly label: string;
  readonly pillClass: string;
} {
  switch (kind) {
    case 'attachment':
      return { label: '上传材料', pillClass: 'pill-sky' };
    case 'memory':
      return { label: '企业记忆', pillClass: 'pill-emerald' };
    case 'execution_rag':
      return { label: '执行经验', pillClass: 'pill-amber' };
    case 'upstream_step':
    default:
      return { label: '上游产出', pillClass: 'pill-muted' };
  }
}

function formatAcceptanceCheckBadge(status: AcceptanceCheckDto['status']): {
  readonly icon: string;
  readonly label: string;
  readonly className: string;
} {
  switch (status) {
    case 'AUTO_PASSED':
      return { icon: '✓', label: '系统已自动核验', className: 'fw-check-passed' };
    case 'FAILED':
      return { icon: '✕', label: '未通过', className: 'fw-check-failed' };
    case 'NEEDS_USER_REVIEW':
    default:
      return { icon: '◎', label: '待你确认', className: 'fw-check-review' };
  }
}

function formatApprovalPreviewKind(kind: ApprovalBusinessPreviewDto['kind']): {
  readonly label: string;
  readonly pillClass: string;
} {
  switch (kind) {
    case 'file_diff':
      return { label: '文件变更', pillClass: 'pill-sky' };
    case 'email':
      return { label: '发送邮件', pillClass: 'pill-amber' };
    case 'publish':
      return { label: '对外发布', pillClass: 'pill-amber' };
    case 'payment':
      return { label: '资金支付', pillClass: 'pill-crimson' };
    case 'generic':
    default:
      return { label: '高风险操作', pillClass: 'pill-amber' };
  }
}

function formatCancelExternalActionItem(item: CancelExternalActionItemDto): string {
  if (typeof item === 'string') {
    return item;
  }
  if (item.summary !== undefined && item.summary.trim().length > 0) {
    return item.summary.trim();
  }
  const parts = [item.capabilityRef, item.targetRef, item.status]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (parts.length > 0) {
    return parts.join(' · ');
  }
  return item.actionIntentId ?? '外部操作';
}

function mergeCancelExternalActions(
  receipt: CancelTaskInDeskResponseDto,
): readonly string[] {
  const raw = [
    ...(receipt.confirmedExternalActions ?? []),
    ...(receipt.committedExternalActions ?? []),
  ];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const item of raw) {
    const label = formatCancelExternalActionItem(item);
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

function formatTaskControlActionLabel(action: TaskControlSuggestionDto['action']): string {
  switch (action) {
    case 'pause':
      return '暂停任务';
    case 'resume':
      return '继续执行';
    case 'cancel':
      return '取消任务';
  }
}

function triggerBrowserDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

interface MediaAttachmentCardProps {
  readonly attachment: MediaAttachmentPublicDto;
  readonly token: string;
  readonly connectionGenRef: RefObject<number>;
  readonly onUnauthorized: (gen: number) => void;
  readonly variant: 'chat' | 'input' | 'deliverable';
}

function MediaAttachmentCard({
  attachment,
  token,
  connectionGenRef,
  onUnauthorized,
  variant,
}: MediaAttachmentCardProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const ticketAbortRef = useRef<AbortController | null>(null);
  const ticketRef = useRef<MediaStreamTicketDto | null>(null);
  const retriedMediaRef = useRef<boolean>(false);

  const [visible, setVisible] = useState<boolean>(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [ticket, setTicket] = useState<MediaStreamTicketDto | null>(null);
  const [loadingTicket, setLoadingTicket] = useState<boolean>(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [mediaFailed, setMediaFailed] = useState<boolean>(false);
  const [actionBusy, setActionBusy] = useState<boolean>(false);

  const isPlayableInline =
    attachment.mediaKind === 'image' ||
    attachment.mediaKind === 'video' ||
    attachment.mediaKind === 'audio';

  const requestTicket = useCallback(async (): Promise<MediaStreamTicketDto | null> => {
    const gen = connectionGenRef.current;
    if (token.trim().length === 0) {
      return null;
    }
    ticketAbortRef.current?.abort();
    const controller = new AbortController();
    ticketAbortRef.current = controller;

    setLoadingTicket(true);
    setTicketError(null);
    setMediaFailed(false);

    try {
      const issued = await issueMediaStreamTicketApi(
        token,
        attachment.attachmentId,
        controller.signal,
      );
      if (gen !== connectionGenRef.current || controller.signal.aborted) {
        return null;
      }
      if (!isSafeMediaUrl(issued.url) || !isSafeMediaUrl(issued.downloadUrl)) {
        setTicketError('媒体预览链接无效，请稍后重试。');
        return null;
      }
      ticketRef.current = issued;
      setTicket(issued);
      return issued;
    } catch (err: unknown) {
      if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
        return null;
      }
      if (err instanceof OpcApiError && err.status === 401) {
        onUnauthorized(gen);
        return null;
      }
      setTicketError('媒体链接加载失败，可点击重试。');
      return null;
    } finally {
      if (ticketAbortRef.current === controller) {
        ticketAbortRef.current = null;
      }
      if (gen === connectionGenRef.current) {
        setLoadingTicket(false);
      }
    }
  }, [attachment.attachmentId, connectionGenRef, onUnauthorized, token]);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null || visible || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '220px 0px', threshold: 0.01 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    ticketAbortRef.current?.abort();
    ticketAbortRef.current = null;
    ticketRef.current = null;
    retriedMediaRef.current = false;
    setTicket(null);
    setTicketError(null);
    setMediaFailed(false);
  }, [attachment.attachmentId, token]);

  useEffect(() => {
    if (!visible || !isPlayableInline || token.trim().length === 0) {
      return;
    }
    if (ticketRef.current !== null) {
      return;
    }
    void requestTicket();
    return () => {
      ticketAbortRef.current?.abort();
      ticketAbortRef.current = null;
    };
  }, [isPlayableInline, requestTicket, token, visible]);

  useEffect(() => {
    return () => {
      ticketAbortRef.current?.abort();
      ticketAbortRef.current = null;
    };
  }, []);

  const handleMediaElementError = useCallback((): void => {
    if (!retriedMediaRef.current) {
      retriedMediaRef.current = true;
      void requestTicket();
      return;
    }
    setMediaFailed(true);
  }, [requestTicket]);

  const handleDownloadAction = useCallback(
    async (e?: MouseEvent<HTMLAnchorElement | HTMLButtonElement>): Promise<void> => {
      if (e !== undefined && isTicketFresh(ticketRef.current)) {
        return;
      }
      e?.preventDefault();
      if (actionBusy) {
        return;
      }
      setActionBusy(true);
      try {
        const fresh = await requestTicket();
        if (fresh !== null && isSafeMediaUrl(fresh.downloadUrl)) {
          triggerBrowserDownload(fresh.downloadUrl, attachment.filename);
        }
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, attachment.filename, requestTicket],
  );

  const handlePreviewAction = useCallback(
    async (e?: MouseEvent<HTMLAnchorElement | HTMLButtonElement>): Promise<void> => {
      if (e !== undefined && isTicketFresh(ticketRef.current)) {
        return;
      }
      e?.preventDefault();
      if (actionBusy) {
        return;
      }
      setActionBusy(true);
      try {
        const fresh = await requestTicket();
        if (fresh !== null && isSafeMediaUrl(fresh.url)) {
          window.open(fresh.url, '_blank', 'noopener,noreferrer');
        }
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, requestTicket],
  );

  const downloadLabel =
    (variant === 'deliverable' || attachment.direction === 'output') &&
    (attachment.mediaKind === 'video' || attachment.mediaKind === 'audio')
      ? '下载成品'
      : '下载';
  const showPdfPreview = isPdfAttachment(attachment);
  const freshTicket = isTicketFresh(ticket) ? ticket : null;

  return (
    <div
      ref={containerRef}
      className={`fw-media-card fw-media-card-${variant} fw-media-kind-${attachment.mediaKind}`}
    >
      {isPlayableInline && (
        <div className="fw-media-stage">
          {ticketError !== null ? (
            <div className="fw-media-placeholder">
              <span>{ticketError}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  retriedMediaRef.current = false;
                  void requestTicket();
                }}
              >
                重新加载
              </button>
            </div>
          ) : mediaFailed ? (
            <div className="fw-media-placeholder">
              <span>在线预览暂不可用，可直接下载到本地查看。</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  retriedMediaRef.current = false;
                  void requestTicket();
                }}
              >
                重试预览
              </button>
            </div>
          ) : ticket === null ? (
            <div className="fw-media-placeholder">
              <span>
                {loadingTicket
                  ? `正在准备${getMediaKindLabel(attachment.mediaKind)}预览...`
                  : `等待加载${getMediaKindLabel(attachment.mediaKind)}预览...`}
              </span>
            </div>
          ) : attachment.mediaKind === 'video' ? (
            <video
              controls
              preload="metadata"
              className="fw-media-video"
              src={ticket.url}
              onError={handleMediaElementError}
            />
          ) : attachment.mediaKind === 'audio' ? (
            <audio
              controls
              preload="metadata"
              className="fw-media-audio"
              src={ticket.url}
              onError={handleMediaElementError}
            />
          ) : (
            <a
              href={ticket.url}
              target="_blank"
              rel="noopener noreferrer"
              className="fw-media-img-link"
              title="点击新窗口查看大图"
              onClick={(e) => void handlePreviewAction(e)}
            >
              <img
                className="fw-media-img"
                src={ticket.url}
                alt={attachment.filename}
                onError={handleMediaElementError}
              />
            </a>
          )}
        </div>
      )}

      <div className="fw-media-meta-row">
        <div className="fw-media-info">
          <div className="fw-media-title-row">
            <span className="pill pill-muted fw-media-kind-pill">
              {showPdfPreview ? 'PDF' : getMediaKindLabel(attachment.mediaKind)}
            </span>
            <span className="fw-media-filename" title={attachment.filename}>
              {attachment.filename}
            </span>
          </div>
          <div className="fw-media-sub">
            <span>{formatFileSize(attachment.byteLength)}</span>
            {attachment.createdAtIso.trim().length > 0 && (
              <span>{formatChineseTime(attachment.createdAtIso)}</span>
            )}
          </div>
          {attachment.summary !== null && attachment.summary.trim().length > 0 && (
            <div className="fw-media-summary">{attachment.summary}</div>
          )}
          {!isPlayableInline && ticketError !== null && (
            <div className="fw-media-inline-error">{ticketError}</div>
          )}
        </div>

        <div className="fw-media-actions">
          {showPdfPreview &&
            (freshTicket !== null ? (
              <a
                href={freshTicket.url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-sm fw-media-link-btn"
                onClick={(e) => void handlePreviewAction(e)}
              >
                预览
              </a>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={actionBusy}
                onClick={() => void handlePreviewAction()}
              >
                {actionBusy ? '打开中...' : '预览'}
              </button>
            ))}

          {freshTicket !== null ? (
            <a
              href={freshTicket.downloadUrl}
              download={attachment.filename}
              rel="noopener noreferrer"
              className="btn btn-sm btn-primary fw-media-link-btn"
              onClick={(e) => void handleDownloadAction(e)}
            >
              {downloadLabel}
            </a>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={actionBusy}
              onClick={() => void handleDownloadAction()}
            >
              {actionBusy ? '准备中...' : downloadLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function FounderWorkspace({
  token,
  connectionGen,
  connectionGenRef,
  session,
  companyStopped,
  tasks,
  approvals,
  overviewEventSeq,
  overviewRefreshSeq,
  onRefreshOverview,
  onUnauthorized,
}: FounderWorkspaceProps) {
  const sessionKey = session !== null ? `${session.companyId}::${session.principalId}` : null;

  // Threading & persistent conversation state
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
  const [threadLoadError, setThreadLoadError] = useState<string | null>(null);
  const [archivingInbox, setArchivingInbox] = useState<boolean>(false);

  // Searchable paginated thread switcher state
  const [threadPickerOpen, setThreadPickerOpen] = useState<boolean>(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState<string>('');
  const [taskThreads, setTaskThreads] = useState<readonly FounderTaskThreadItemDto[]>([]);
  const [totalTaskThreads, setTotalTaskThreads] = useState<number>(0);
  const [hasMoreTaskThreads, setHasMoreTaskThreads] = useState<boolean>(false);
  const [loadingThreadList, setLoadingThreadList] = useState<boolean>(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState<boolean>(false);
  const [threadListError, setThreadListError] = useState<string | null>(null);

  // Composer & multimodal upload state
  const [composerText, setComposerText] = useState<string>('');
  const [preferredIntensity, setPreferredIntensity] = useState<ProposalIntensity>('standard');
  const [pendingUploads, setPendingUploads] = useState<readonly PendingUploadItem[]>([]);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [sendingChat, setSendingChat] = useState<boolean>(false);
  const [chatError, setChatError] = useState<string | null>(null);

  // Proposal dispatch state
  const [confirmingProposalId, setConfirmingProposalId] = useState<string | null>(null);
  const [draftErrorByProposal, setDraftErrorByProposal] = useState<
    Readonly<Record<string, { readonly message: string; readonly retryable: boolean }>>
  >({});

  // Right pane: tasks, deliverables, review, approvals
  const [taskFilter, setTaskFilter] = useState<TaskFilterMode>('all');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [deliverablesByTask, setDeliverablesByTask] = useState<
    Readonly<Record<string, TaskDeliverablesUserDto>>
  >({});
  const [loadingDeliverableTaskId, setLoadingDeliverableTaskId] = useState<string | null>(null);
  const [deliverableErrorByTask, setDeliverableErrorByTask] = useState<
    Readonly<Record<string, string>>
  >({});
  const [taskNoticeByTask, setTaskNoticeByTask] = useState<
    Readonly<Record<string, { readonly tone: 'info' | 'warn'; readonly text: string }>>
  >({});
  const [verifyingStepId, setVerifyingStepId] = useState<string | null>(null);
  const [taskActionBusyId, setTaskActionBusyId] = useState<string | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState<{
    readonly tone: 'info' | 'warn';
    readonly text: string;
  } | null>(null);
  const [reviewNotesByStepId, setReviewNotesByStepId] = useState<
    Readonly<Record<string, string>>
  >({});
  const [focusedReview, setFocusedReview] = useState<FocusedReviewTarget | null>(null);
  const [filledFeedbackTurnId, setFilledFeedbackTurnId] = useState<string | null>(null);

  // Delegation controls, clarifications, and mid-flight plan revisions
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
  const [confirmCancelTaskId, setConfirmCancelTaskId] = useState<string | null>(null);
  const [cancelReasonByTask, setCancelReasonByTask] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [cancelReceiptByTask, setCancelReceiptByTask] = useState<
    Readonly<Record<string, CancelTaskInDeskResponseDto>>
  >({});
  const [confirmCancelSuggestionTurnId, setConfirmCancelSuggestionTurnId] = useState<string | null>(
    null,
  );
  const [replanningTurnId, setReplanningTurnId] = useState<string | null>(null);
  const [appliedReplanByTurnId, setAppliedReplanByTurnId] = useState<
    Readonly<Record<string, AppliedReplanState>>
  >({});
  const [replanErrorByTurnId, setReplanErrorByTurnId] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [staleReplanByTurnId, setStaleReplanByTurnId] = useState<Readonly<Record<string, boolean>>>(
    {},
  );

  // Refs for fresh state inside async handlers
  const inboxThreadRef = useRef<FounderThreadSummaryDto | null>(inboxThread);
  inboxThreadRef.current = inboxThread;

  const activeThreadRef = useRef<FounderThreadSummaryDto | null>(activeThread);
  activeThreadRef.current = activeThread;

  const activeThreadTaskStatusRef = useRef<string | null>(activeThreadTaskStatus);
  activeThreadTaskStatusRef.current = activeThreadTaskStatus;

  const taskThreadsRef = useRef<readonly FounderTaskThreadItemDto[]>(taskThreads);
  taskThreadsRef.current = taskThreads;

  const threadSearchQueryRef = useRef<string>(threadSearchQuery);
  threadSearchQueryRef.current = threadSearchQuery;

  const chatTurnsRef = useRef<readonly ChatTurnItem[]>(chatTurns);
  chatTurnsRef.current = chatTurns;

  const threadAttachmentsRef = useRef<readonly MediaAttachmentPublicDto[]>(threadAttachments);
  threadAttachmentsRef.current = threadAttachments;

  const pendingUploadsRef = useRef<readonly PendingUploadItem[]>(pendingUploads);
  pendingUploadsRef.current = pendingUploads;

  const reviewNotesByStepIdRef = useRef<Readonly<Record<string, string>>>(reviewNotesByStepId);
  reviewNotesByStepIdRef.current = reviewNotesByStepId;

  const focusedReviewRef = useRef<FocusedReviewTarget | null>(focusedReview);
  focusedReviewRef.current = focusedReview;

  const deliverablesByTaskRef =
    useRef<Readonly<Record<string, TaskDeliverablesUserDto>>>(deliverablesByTask);
  deliverablesByTaskRef.current = deliverablesByTask;

  const clarificationDraftByIdRef =
    useRef<Readonly<Record<string, string>>>(clarificationDraftById);
  clarificationDraftByIdRef.current = clarificationDraftById;

  const clarificationAttachReadyByIdRef = useRef<Readonly<Record<string, boolean>>>(
    clarificationAttachReadyById,
  );
  clarificationAttachReadyByIdRef.current = clarificationAttachReadyById;

  const cancelReasonByTaskRef = useRef<Readonly<Record<string, string>>>(cancelReasonByTask);
  cancelReasonByTaskRef.current = cancelReasonByTask;

  const filledFeedbackTimerRef = useRef<number | null>(null);
  const searchDebounceTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef<number>(0);

  // AbortControllers & sequence guards
  const threadListAbortRef = useRef<AbortController | null>(null);
  const threadListReqSeqRef = useRef<number>(0);
  const threadLoadAbortRef = useRef<AbortController | null>(null);
  const threadLoadReqSeqRef = useRef<number>(0);
  const chatAbortRef = useRef<AbortController | null>(null);
  const confirmAbortRef = useRef<AbortController | null>(null);
  const deliverablesAbortRef = useRef<AbortController | null>(null);
  const deliverablesReqSeqRef = useRef<number>(0);
  const activeThreadDeliverablesAbortRef = useRef<AbortController | null>(null);
  const activeThreadDeliverablesReqSeqRef = useRef<number>(0);
  const actionAbortRef = useRef<AbortController | null>(null);
  const replanAbortRef = useRef<AbortController | null>(null);
  const clarificationAbortRef = useRef<AbortController | null>(null);
  const uploadAbortMapRef = useRef<Map<string, AbortController>>(new Map());

  // DOM refs
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const threadPickerContainerRef = useRef<HTMLDivElement | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement | null>(null);
  const clarificationInputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());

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

  const abortAllWorkspaceRequests = useCallback((): void => {
    threadListAbortRef.current?.abort();
    threadListAbortRef.current = null;
    threadLoadAbortRef.current?.abort();
    threadLoadAbortRef.current = null;
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    confirmAbortRef.current?.abort();
    confirmAbortRef.current = null;
    deliverablesAbortRef.current?.abort();
    deliverablesAbortRef.current = null;
    activeThreadDeliverablesAbortRef.current?.abort();
    activeThreadDeliverablesAbortRef.current = null;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    replanAbortRef.current?.abort();
    replanAbortRef.current = null;
    clarificationAbortRef.current?.abort();
    clarificationAbortRef.current = null;
    for (const controller of uploadAbortMapRef.current.values()) {
      controller.abort();
    }
    uploadAbortMapRef.current.clear();
  }, []);

  const saveActiveThreadPointer = useCallback(
    (threadId: string, targetSession: SessionIdentityDto | null): void => {
      if (targetSession === null) {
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

  const loadThreadList = useCallback(
    async (
      query: string,
      offset: number,
      append: boolean,
    ): Promise<{
      readonly inboxThread: FounderThreadSummaryDto;
      readonly taskThreads: readonly FounderTaskThreadItemDto[];
    } | null> => {
      const gen = connectionGenRef.current;
      const currentToken = token;
      if (currentToken.trim().length === 0 || session === null || !session.canUseFounderDesk) {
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
        const res = await listFounderThreadsApi(currentToken, {
          ...(query.trim().length > 0 ? { q: query.trim() } : {}),
          limit: THREAD_PAGE_SIZE,
          offset,
          signal: controller.signal,
        });
        if (
          gen !== connectionGenRef.current ||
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
          gen !== connectionGenRef.current ||
          seq !== threadListReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortException(err)
        ) {
          return null;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return null;
        }
        setThreadListError(formatUserFacingError(err));
        return null;
      } finally {
        if (threadListAbortRef.current === controller) {
          threadListAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === threadListReqSeqRef.current) {
          setLoadingThreadList(false);
          setLoadingMoreThreads(false);
        }
      }
    },
    [connectionGenRef, onUnauthorized, session, token],
  );

  const openThreadById = useCallback(
    async (
      threadId: string,
      options?: { readonly silent?: boolean; readonly preserveUploads?: boolean },
    ): Promise<boolean> => {
      const gen = connectionGenRef.current;
      const currentToken = token;
      const currentSession = session;
      if (
        currentToken.trim().length === 0 ||
        currentSession === null ||
        !currentSession.canUseFounderDesk
      ) {
        return false;
      }

      const isDifferentThread = activeThreadRef.current?.threadId !== threadId;
      const seq = ++threadLoadReqSeqRef.current;
      threadLoadAbortRef.current?.abort();
      const controller = new AbortController();
      threadLoadAbortRef.current = controller;

      if (isDifferentThread) {
        chatAbortRef.current?.abort();
        chatAbortRef.current = null;
        setSendingChat(false);
        setChatError(null);
        setDraftErrorByProposal({});
        if (!options?.preserveUploads) {
          clearAllPendingUploads();
        }
      }

      if (!options?.silent) {
        setLoadingThread(true);
      }
      setThreadLoadError(null);

      try {
        const res = await fetchThreadMessagesApi(currentToken, threadId, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return false;
        }
        const turns = res.messages.map(mapThreadMessageToTurn);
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
        saveActiveThreadPointer(res.thread.threadId, currentSession);
        return true;
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortException(err)
        ) {
          return false;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return false;
        }
        setThreadLoadError(formatUserFacingError(err));
        return false;
      } finally {
        if (threadLoadAbortRef.current === controller) {
          threadLoadAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === threadLoadReqSeqRef.current) {
          setLoadingThread(false);
        }
      }
    },
    [
      clearAllPendingUploads,
      connectionGenRef,
      onUnauthorized,
      saveActiveThreadPointer,
      session,
      token,
    ],
  );

  const openTaskThread = useCallback(
    async (
      taskId: string,
      knownThreadId?: string | null,
      options?: { readonly forceReload?: boolean },
    ): Promise<void> => {
      const gen = connectionGenRef.current;
      const currentToken = token;
      const currentSession = session;
      if (
        currentToken.trim().length === 0 ||
        currentSession === null ||
        !currentSession.canUseFounderDesk
      ) {
        return;
      }
      if (
        !options?.forceReload &&
        activeThreadRef.current?.kind === 'task' &&
        activeThreadRef.current.taskId === taskId
      ) {
        return;
      }

      const cachedThreadId =
        knownThreadId ??
        taskThreadsRef.current.find((item) => item.taskId === taskId)?.threadId ??
        null;

      if (cachedThreadId !== null && cachedThreadId.trim().length > 0) {
        await openThreadById(cachedThreadId);
        return;
      }

      const seq = ++threadLoadReqSeqRef.current;
      threadLoadAbortRef.current?.abort();
      const controller = new AbortController();
      threadLoadAbortRef.current = controller;

      chatAbortRef.current?.abort();
      chatAbortRef.current = null;
      setSendingChat(false);
      setChatError(null);
      setThreadLoadError(null);
      setLoadingThread(true);
      clearAllPendingUploads();

      try {
        const created = await createOrOpenFounderThreadApi(
          currentToken,
          { kind: 'task', taskId },
          controller.signal,
        );
        if (
          gen !== connectionGenRef.current ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return;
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
        await openThreadById(created.threadId);
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== threadLoadReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortException(err)
        ) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setThreadLoadError(formatUserFacingError(err));
        setLoadingThread(false);
      }
    },
    [
      clearAllPendingUploads,
      connectionGenRef,
      loadThreadList,
      onUnauthorized,
      openThreadById,
      session,
      token,
    ],
  );

  const openInboxThread = useCallback(async (): Promise<void> => {
    const existingInbox = inboxThreadRef.current;
    if (existingInbox !== null) {
      if (activeThreadRef.current?.threadId === existingInbox.threadId) {
        return;
      }
      await openThreadById(existingInbox.threadId);
      return;
    }

    const gen = connectionGenRef.current;
    const currentToken = token;
    if (currentToken.trim().length === 0 || session === null || !session.canUseFounderDesk) {
      return;
    }
    setLoadingThread(true);
    setThreadLoadError(null);
    try {
      const thread = await createOrOpenFounderThreadApi(currentToken, { kind: 'inbox' });
      if (gen !== connectionGenRef.current) {
        return;
      }
      inboxThreadRef.current = thread;
      setInboxThread(thread);
      await openThreadById(thread.threadId);
    } catch (err: unknown) {
      if (gen !== connectionGenRef.current || isAbortException(err)) {
        return;
      }
      if (err instanceof OpcApiError && err.status === 401) {
        onUnauthorized(gen);
        return;
      }
      setThreadLoadError(formatUserFacingError(err));
      setLoadingThread(false);
    }
  }, [connectionGenRef, onUnauthorized, openThreadById, session, token]);

  // Reset workspace state and hydrate server-persisted threads on session/connection change.
  useEffect(() => {
    abortAllWorkspaceRequests();
    clearAllPendingUploads();
    threadListReqSeqRef.current += 1;
    threadLoadReqSeqRef.current += 1;
    deliverablesReqSeqRef.current += 1;
    activeThreadDeliverablesReqSeqRef.current += 1;
    dragDepthRef.current = 0;

    setInboxThread(null);
    inboxThreadRef.current = null;
    setActiveThread(null);
    activeThreadRef.current = null;
    setActiveThreadTaskStatus(null);
    activeThreadTaskStatusRef.current = null;
    setActiveThreadTaskBusinessStatus(null);
    setThreadAttachments([]);
    threadAttachmentsRef.current = [];
    setChatTurns([]);
    chatTurnsRef.current = [];
    setLoadingThread(false);
    setThreadLoadError(null);
    setArchivingInbox(false);
    setThreadPickerOpen(false);
    setThreadSearchQuery('');
    threadSearchQueryRef.current = '';
    setTaskThreads([]);
    taskThreadsRef.current = [];
    setTotalTaskThreads(0);
    setHasMoreTaskThreads(false);
    setLoadingThreadList(false);
    setLoadingMoreThreads(false);
    setThreadListError(null);
    setComposerText('');
    setIsDragOver(false);
    setSendingChat(false);
    setChatError(null);
    setConfirmingProposalId(null);
    setDraftErrorByProposal({});
    setSelectedTaskId(null);
    setDeliverablesByTask({});
    setLoadingDeliverableTaskId(null);
    setDeliverableErrorByTask({});
    setTaskNoticeByTask({});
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
    setConfirmCancelTaskId(null);
    setCancelReasonByTask({});
    setCancelReceiptByTask({});
    setConfirmCancelSuggestionTurnId(null);
    setReplanningTurnId(null);
    setAppliedReplanByTurnId({});
    setReplanErrorByTurnId({});
    setStaleReplanByTurnId({});

    if (filledFeedbackTimerRef.current !== null) {
      window.clearTimeout(filledFeedbackTimerRef.current);
      filledFeedbackTimerRef.current = null;
    }
    if (searchDebounceTimerRef.current !== null) {
      window.clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }

    if (session === null || !session.canUseFounderDesk || token.trim().length === 0) {
      return;
    }

    const gen = connectionGenRef.current;
    const currentSession = session;

    const hydrate = async (): Promise<void> => {
      const listed = await loadThreadList('', 0, false);
      if (listed === null || gen !== connectionGenRef.current) {
        return;
      }

      let savedThreadId: string | null = null;
      try {
        const stored = window.sessionStorage.getItem(getActiveThreadStorageKey(currentSession));
        if (stored !== null && stored.trim().length > 0) {
          savedThreadId = stored.trim();
        }
      } catch {
        // ignore storage errors
      }

      if (savedThreadId !== null && savedThreadId !== listed.inboxThread.threadId) {
        const loadedSaved = await openThreadById(savedThreadId);
        if (gen !== connectionGenRef.current) {
          return;
        }
        if (loadedSaved) {
          if (
            activeThreadRef.current?.kind === 'task' &&
            activeThreadRef.current.taskId !== null
          ) {
            setSelectedTaskId(activeThreadRef.current.taskId);
          }
          return;
        }
      }

      await openThreadById(listed.inboxThread.threadId);
    };

    void hydrate();

    return () => {
      abortAllWorkspaceRequests();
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, connectionGen]);

  // Close thread picker popover on outside click or Escape key.
  useEffect(() => {
    if (!threadPickerOpen) {
      return;
    }
    const handlePointerDown = (event: globalThis.MouseEvent): void => {
      const root = threadPickerContainerRef.current;
      if (root !== null && !root.contains(event.target as Node | null)) {
        setThreadPickerOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setThreadPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.requestAnimationFrame(() => {
      threadSearchInputRef.current?.focus();
    });
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [threadPickerOpen]);

  // Keep chat scrolled near latest turn when messages append or thread switches.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el !== null) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeThread?.threadId, chatTurns.length, sendingChat]);

  const loadTaskDeliverables = useCallback(
    async (taskId: string, silent = false): Promise<void> => {
      const gen = connectionGenRef.current;
      const currentToken = token;
      if (currentToken.trim().length === 0) {
        return;
      }
      const seq = ++deliverablesReqSeqRef.current;
      deliverablesAbortRef.current?.abort();
      const controller = new AbortController();
      deliverablesAbortRef.current = controller;

      if (!silent) {
        setLoadingDeliverableTaskId(taskId);
      }
      setDeliverableErrorByTask((prev) => {
        if (!(taskId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[taskId];
        return next;
      });

      try {
        const data = await fetchTaskDeliverablesUser(currentToken, taskId, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== deliverablesReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        setDeliverablesByTask((prev) => ({
          ...prev,
          [taskId]: data,
        }));
        if (
          activeThreadRef.current?.kind === 'task' &&
          activeThreadRef.current.taskId === taskId
        ) {
          activeThreadTaskStatusRef.current = data.status;
          setActiveThreadTaskStatus(data.status);
          setActiveThreadTaskBusinessStatus(data.businessStatus);
        }
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== deliverablesReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortException(err)
        ) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setDeliverableErrorByTask((prev) => ({
          ...prev,
          [taskId]: formatUserFacingError(err),
        }));
      } finally {
        if (deliverablesAbortRef.current === controller) {
          deliverablesAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === deliverablesReqSeqRef.current) {
          setLoadingDeliverableTaskId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [connectionGenRef, onUnauthorized, token],
  );

  const sortedTasks = useMemo(() => {
    return [...tasks].sort((a, b) => {
      const timeA = Date.parse(a.createdAt || a.updatedAt);
      const timeB = Date.parse(b.createdAt || b.updatedAt);
      if (Number.isNaN(timeA) || Number.isNaN(timeB)) {
        return b.createdAt.localeCompare(a.createdAt);
      }
      return timeB - timeA;
    });
  }, [tasks]);

  const tasksById = useMemo(() => {
    const map = new Map<string, TaskDto>();
    for (const task of tasks) {
      map.set(task.taskId, task);
    }
    return map;
  }, [tasks]);

  const kpiCounts = useMemo(() => {
    let pendingReview = 0;
    let inProgress = 0;
    let completed = 0;
    for (const task of tasks) {
      if (taskNeedsFounderReview(task)) {
        pendingReview += 1;
      } else if (task.status === 'READY' || task.status === 'ACTIVE') {
        inProgress += 1;
      } else if (task.status === 'COMPLETED') {
        completed += 1;
      }
    }
    return { pendingReview, inProgress, completed };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    return sortedTasks.filter((task) => {
      if (taskFilter === 'review') {
        return taskNeedsFounderReview(task);
      }
      if (taskFilter === 'active') {
        return (task.status === 'READY' || task.status === 'ACTIVE') && !taskNeedsFounderReview(task);
      }
      if (taskFilter === 'completed') {
        return task.status === 'COMPLETED';
      }
      return true;
    });
  }, [sortedTasks, taskFilter]);

  const selectedTask = selectedTaskId !== null ? tasksById.get(selectedTaskId) : undefined;
  const selectedTaskFingerprint = buildTaskFingerprint(selectedTask);

  // Automatically fetch/refresh deliverables whenever the selected (expanded) task changes,
  // updates in overview, or on every live refresh cycle — even if the task is outside overview.tasks.
  useEffect(() => {
    if (selectedTaskId === null) {
      deliverablesReqSeqRef.current += 1;
      deliverablesAbortRef.current?.abort();
      deliverablesAbortRef.current = null;
      return;
    }
    const hasCached = deliverablesByTaskRef.current[selectedTaskId] !== undefined;
    void loadTaskDeliverables(selectedTaskId, hasCached);
    return () => {
      deliverablesAbortRef.current?.abort();
    };
  }, [
    loadTaskDeliverables,
    overviewEventSeq,
    overviewRefreshSeq,
    selectedTaskFingerprint,
    selectedTaskId,
    tasks,
  ]);

  const activeThreadTaskId =
    activeThread?.kind === 'task' && activeThread.taskId !== null ? activeThread.taskId : null;

  const activeLiveTask = useMemo(() => {
    if (activeThreadTaskId === null) {
      return undefined;
    }
    return tasksById.get(activeThreadTaskId);
  }, [activeThreadTaskId, tasksById]);

  const activeLiveTaskFingerprint = buildTaskFingerprint(activeLiveTask);

  // Keep deliverables hydrated for the active task thread even when its right-pane card is collapsed
  // or when the task falls outside overview.tasks, refreshing on every live refresh cycle.
  useEffect(() => {
    if (
      activeThreadTaskId === null ||
      activeThreadTaskId === selectedTaskId ||
      token.trim().length === 0
    ) {
      activeThreadDeliverablesReqSeqRef.current += 1;
      activeThreadDeliverablesAbortRef.current?.abort();
      activeThreadDeliverablesAbortRef.current = null;
      return;
    }
    const gen = connectionGenRef.current;
    const seq = ++activeThreadDeliverablesReqSeqRef.current;
    activeThreadDeliverablesAbortRef.current?.abort();
    const controller = new AbortController();
    activeThreadDeliverablesAbortRef.current = controller;

    void fetchTaskDeliverablesUser(token, activeThreadTaskId, controller.signal)
      .then((data) => {
        if (
          gen !== connectionGenRef.current ||
          seq !== activeThreadDeliverablesReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        setDeliverablesByTask((prev) => ({
          ...prev,
          [activeThreadTaskId]: data,
        }));
        if (
          activeThreadRef.current?.kind === 'task' &&
          activeThreadRef.current.taskId === activeThreadTaskId
        ) {
          activeThreadTaskStatusRef.current = data.status;
          setActiveThreadTaskStatus(data.status);
          setActiveThreadTaskBusinessStatus(data.businessStatus);
        }
      })
      .catch((err: unknown) => {
        if (
          gen !== connectionGenRef.current ||
          seq !== activeThreadDeliverablesReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortException(err)
        ) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
        }
      })
      .finally(() => {
        if (activeThreadDeliverablesAbortRef.current === controller) {
          activeThreadDeliverablesAbortRef.current = null;
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    activeLiveTaskFingerprint,
    activeThreadTaskId,
    connectionGenRef,
    onUnauthorized,
    overviewEventSeq,
    overviewRefreshSeq,
    selectedTaskId,
    tasks,
    token,
  ]);

  const resolvedActiveTaskStatus = activeLiveTask?.status ?? activeThreadTaskStatus;
  const isCompletedTaskThread =
    activeThread?.kind === 'task' && resolvedActiveTaskStatus === 'COMPLETED';

  // Compute unlinked input attachment IDs in the current thread available to carry into a new proposal dispatch.
  const proposalCandidateAttachmentIds = useMemo(() => {
    const alreadyDispatchedIds = new Set<string>();
    for (const turn of chatTurns) {
      if (turn.dispatch?.phase === 'DISPATCHED') {
        for (const attId of turn.dispatch.attachmentIds) {
          alreadyDispatchedIds.add(attId);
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

  const handleOpenTaskAndThread = useCallback(
    (taskId: string, knownThreadId?: string | null): void => {
      setTaskFilter('all');
      setSelectedTaskId(taskId);
      setThreadPickerOpen(false);
      if (session?.canUseFounderDesk) {
        void openTaskThread(taskId, knownThreadId);
      }
    },
    [openTaskThread, session?.canUseFounderDesk],
  );

  const handleToggleTaskCard = useCallback(
    (taskId: string): void => {
      if (selectedTaskId === taskId) {
        setSelectedTaskId(null);
        return;
      }
      setSelectedTaskId(taskId);
      if (session?.canUseFounderDesk) {
        void openTaskThread(taskId);
      }
    },
    [openTaskThread, selectedTaskId, session?.canUseFounderDesk],
  );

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

  const handleToggleThreadPicker = useCallback((): void => {
    setThreadPickerOpen((prev) => {
      const next = !prev;
      if (next) {
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      }
      return next;
    });
  }, [loadThreadList]);

  const handleStartNewInboxThread = useCallback(async (): Promise<void> => {
    if (
      session === null ||
      !session.canUseFounderDesk ||
      sendingChat ||
      archivingInbox ||
      token.trim().length === 0
    ) {
      return;
    }
    const gen = connectionGenRef.current;
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    clearAllPendingUploads();
    setSendingChat(false);
    setChatError(null);
    setThreadLoadError(null);
    setDraftErrorByProposal({});
    setComposerText('');
    setFocusedReview(null);
    setArchivingInbox(true);

    try {
      const created = await createOrOpenFounderThreadApi(token, {
        kind: 'inbox',
        archivePrevious: true,
      });
      if (gen !== connectionGenRef.current) {
        return;
      }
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
      void loadThreadList(threadSearchQueryRef.current, 0, false);
    } catch (err: unknown) {
      if (gen !== connectionGenRef.current || isAbortException(err)) {
        return;
      }
      if (err instanceof OpcApiError && err.status === 401) {
        onUnauthorized(gen);
        return;
      }
      setChatError(formatUserFacingError(err));
    } finally {
      if (gen === connectionGenRef.current) {
        setArchivingInbox(false);
      }
    }
  }, [
    archivingInbox,
    clearAllPendingUploads,
    connectionGenRef,
    loadThreadList,
    onUnauthorized,
    saveActiveThreadPointer,
    sendingChat,
    session,
    token,
  ]);

  const handleStartReviewDiscussion = useCallback(
    (taskId: string, taskTitle: string, step: TaskDeliverableStepUserDto): void => {
      setFocusedReview({
        taskId,
        taskTitle,
        stepId: step.stepId,
        stepTitle: step.title,
      });
      if (session?.canUseFounderDesk) {
        void openTaskThread(taskId);
      }
      window.requestAnimationFrame(() => {
        composerInputRef.current?.focus();
      });
    },
    [openTaskThread, session?.canUseFounderDesk],
  );

  const handleFillReviewNotesFromTurn = useCallback(
    (
      turn: ChatTurnItem,
      target: { readonly taskId: string; readonly stepId: string },
    ): void => {
      const concise = turn.content.trim().slice(0, 2000);
      if (concise.length === 0) {
        return;
      }
      setReviewNotesByStepId((prev) => ({
        ...prev,
        [target.stepId]: concise,
      }));
      setTaskFilter('all');
      setSelectedTaskId(target.taskId);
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

  const ensureActiveThreadForAction = useCallback(async (): Promise<FounderThreadSummaryDto | null> => {
    if (activeThreadRef.current !== null) {
      return activeThreadRef.current;
    }
    if (inboxThreadRef.current !== null) {
      activeThreadRef.current = inboxThreadRef.current;
      setActiveThread(inboxThreadRef.current);
      return inboxThreadRef.current;
    }
    if (token.trim().length === 0 || session === null || !session.canUseFounderDesk) {
      return null;
    }
    const created = await createOrOpenFounderThreadApi(token, { kind: 'inbox' });
    inboxThreadRef.current = created;
    activeThreadRef.current = created;
    setInboxThread(created);
    setActiveThread(created);
    saveActiveThreadPointer(created.threadId, session);
    return created;
  }, [saveActiveThreadPointer, session, token]);

  const startSingleFileUpload = useCallback(
    async (localId: string, file: File): Promise<void> => {
      const gen = connectionGenRef.current;
      const currentToken = token;
      if (currentToken.trim().length === 0 || session === null || !session.canUseFounderDesk) {
        return;
      }

      const controller = new AbortController();
      uploadAbortMapRef.current.set(localId, controller);

      let targetThread: FounderThreadSummaryDto | null = null;
      try {
        targetThread = await ensureActiveThreadForAction();
      } catch (err: unknown) {
        uploadAbortMapRef.current.delete(localId);
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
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

      if (gen !== connectionGenRef.current || controller.signal.aborted) {
        uploadAbortMapRef.current.delete(localId);
        return;
      }

      const targetTaskId =
        targetThread !== null &&
        targetThread.kind === 'task' &&
        targetThread.taskId !== null &&
        (tasksById.get(targetThread.taskId)?.status ?? activeThreadTaskStatusRef.current) !==
          'COMPLETED'
          ? targetThread.taskId
          : undefined;

      try {
        const uploaded = await uploadFounderAttachmentApi(currentToken, file, {
          ...(targetThread !== null ? { threadId: targetThread.threadId } : {}),
          ...(targetTaskId !== undefined ? { taskId: targetTaskId } : {}),
          onProgress: (pct) => {
            if (gen !== connectionGenRef.current || controller.signal.aborted) {
              return;
            }
            setPendingUploads((prev) =>
              prev.map((item) =>
                item.localId === localId ? { ...item, progress: pct } : item,
              ),
            );
          },
          signal: controller.signal,
        });

        if (gen !== connectionGenRef.current || controller.signal.aborted) {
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
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setPendingUploads((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'error',
                  errorMessage: formatUserFacingError(err),
                }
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
      connectionGenRef,
      ensureActiveThreadForAction,
      onUnauthorized,
      session,
      tasksById,
      token,
    ],
  );

  const enqueueFilesForUpload = useCallback(
    (files: readonly File[]): void => {
      if (session === null || !session.canUseFounderDesk || files.length === 0) {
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
    [session, startSingleFileUpload],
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
    [startSingleFileUpload],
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

  const handleComposerDragEnter = useCallback((e: DragEvent<HTMLFormElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) {
      return;
    }
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleComposerDragOver = useCallback((e: DragEvent<HTMLFormElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleComposerDragLeave = useCallback((e: DragEvent<HTMLFormElement>): void => {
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
    (e: DragEvent<HTMLFormElement>): void => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (sendingChat || session === null || !session.canUseFounderDesk) {
        return;
      }
      const droppedFiles = Array.from(e.dataTransfer.files);
      if (droppedFiles.length > 0) {
        enqueueFilesForUpload(droppedFiles);
      }
    },
    [enqueueFilesForUpload, sendingChat, session],
  );

  const handleComposerPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>): void => {
      if (sendingChat || session === null || !session.canUseFounderDesk) {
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
    [enqueueFilesForUpload, sendingChat, session],
  );

  const handleSendChat = useCallback(
    async (rawText: string, focusTaskIdOverride?: string): Promise<void> => {
      const trimmed = rawText.trim();
      const hasUploading = pendingUploadsRef.current.some((item) => item.status === 'uploading');
      const readyUploadItems = pendingUploadsRef.current.filter(
        (item) => item.status === 'ready' && item.attachment !== null,
      );
      const readyAttachments = readyUploadItems
        .map((item) => item.attachment)
        .filter((att): att is MediaAttachmentPublicDto => att !== null);

      if (
        sendingChat ||
        hasUploading ||
        (trimmed.length === 0 && readyAttachments.length === 0)
      ) {
        return;
      }
      if (session === null || !session.canUseFounderDesk) {
        return;
      }

      const gen = connectionGenRef.current;
      const currentToken = token;
      const effectiveContent =
        trimmed.length > 0 ? trimmed : '已上传附件，请查看并协助处理。';

      setChatError(null);
      setSendingChat(true);

      let targetThread: FounderThreadSummaryDto | null = null;
      try {
        targetThread = await ensureActiveThreadForAction();
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setSendingChat(false);
        setChatError(formatUserFacingError(err));
        return;
      }

      if (gen !== connectionGenRef.current) {
        return;
      }

      const targetThreadId = targetThread?.threadId;
      const optimisticUserTurnId = newIdempotencyKey();
      const userTurn: ChatTurnItem = {
        id: optimisticUserTurnId,
        role: 'user',
        content: effectiveContent,
        createdAtIso: new Date().toISOString(),
        attachments: readyAttachments,
      };
      const updatedTurns = [...chatTurnsRef.current, userTurn];
      chatTurnsRef.current = updatedTurns;
      setChatTurns(updatedTurns);
      setComposerText('');

      // Clear sent ready upload chips and revoke their local blob preview URLs.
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

      const requestId = newIdempotencyKey();
      const recentSlice = updatedTurns.slice(-20);
      const boundedMessagesReversed: FounderDeskChatMessageDto[] = [];
      let totalChars = 0;
      for (let i = recentSlice.length - 1; i >= 0; i -= 1) {
        const turn = recentSlice[i];
        if (turn === undefined) {
          continue;
        }
        const clipped = turn.content.slice(0, 4000);
        if (boundedMessagesReversed.length > 0 && totalChars + clipped.length > 24_000) {
          break;
        }
        boundedMessagesReversed.push({
          role: turn.role,
          content: clipped,
        });
        totalChars += clipped.length;
      }
      const boundedMessages = boundedMessagesReversed.reverse();

      const activeFocus = focusedReviewRef.current;
      const fallbackTaskFocus =
        activeFocus === null
          ? focusTaskIdOverride !== undefined && focusTaskIdOverride.trim().length > 0
            ? focusTaskIdOverride.trim()
            : targetThread?.kind === 'task' && targetThread.taskId !== null
              ? targetThread.taskId
              : undefined
          : undefined;
      const attachmentIds = readyAttachments.map((att) => att.attachmentId);

      try {
        const res = await sendFounderDeskChatApi(
          currentToken,
          {
            requestId,
            messages: boundedMessages,
            preferredIntensity,
            ...(targetThreadId !== undefined ? { threadId: targetThreadId } : {}),
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
            ...(activeFocus !== null
              ? {
                  focusTaskId: activeFocus.taskId,
                  focusStepId: activeFocus.stepId,
                }
              : fallbackTaskFocus !== undefined
                ? { focusTaskId: fallbackTaskFocus }
                : {}),
          },
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }

        const effectiveThreadId = res.threadId ?? targetThreadId;
        const rawProposal = res.publicProposal ?? res.proposal;
        const publicProposal =
          rawProposal !== null && rawProposal !== undefined
            ? toPublicProposal(rawProposal)
            : null;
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

        // If the server persisted a proposal message without returning proposalId in the chat payload,
        // sync the authoritative messageId/proposalId from the thread messages endpoint before exposing the card.
        if (
          publicProposal !== null &&
          res.proposalId === undefined &&
          effectiveThreadId !== undefined
        ) {
          try {
            const synced = await fetchThreadMessagesApi(
              currentToken,
              effectiveThreadId,
              controller.signal,
            );
            if (gen !== connectionGenRef.current || controller.signal.aborted) {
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
              if (
                matchedMsg.canDispatch === false ||
                matchedMsg.proposal?.canDispatch === false
              ) {
                resolvedCanDispatch = false;
              } else if (resolvedCanDispatch === undefined) {
                resolvedCanDispatch =
                  matchedMsg.proposal?.canDispatch ?? matchedMsg.canDispatch;
              }
              resolvedCapabilityBlockers = mergeCapabilityBlockers(
                resolvedCapabilityBlockers,
                matchedMsg.capabilityBlockers,
                matchedMsg.proposal?.capabilityBlockers,
              );
            }
            threadAttachmentsRef.current = synced.threadAttachments;
            setThreadAttachments(synced.threadAttachments);
          } catch {
            // keep local fallback identifiers if silent sync fails
          }
        }

        const draft =
          publicProposal !== null ? buildDraftFromProposal(publicProposal) : undefined;

        const assistantTurn: ChatTurnItem = {
          id: resolvedAssistantId,
          role: 'assistant',
          content: res.reply,
          createdAtIso: new Date().toISOString(),
          mode: res.mode,
          ...(res.followUpQuestions.length > 0
            ? { followUpQuestions: [...res.followUpQuestions] }
            : {}),
          ...(resolvedProposalId !== undefined ? { proposalId: resolvedProposalId } : {}),
          ...(draft !== undefined ? { draft } : {}),
          ...(resolvedDispatch !== undefined ? { dispatch: resolvedDispatch } : {}),
          ...(res.referencedTasks.length > 0 ? { referencedTasks: [...res.referencedTasks] } : {}),
          ...(res.degraded ? { degraded: true } : {}),
          ...(activeFocus !== null
            ? {
                focusTaskId: activeFocus.taskId,
                focusStepId: activeFocus.stepId,
                focusStepTitle: activeFocus.stepTitle,
              }
            : fallbackTaskFocus !== undefined
              ? { focusTaskId: fallbackTaskFocus }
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

        const nextTurns = chatTurnsRef.current
          .map((turn) =>
            turn.id === optimisticUserTurnId
              ? {
                  ...turn,
                  id: res.userMessageId ?? turn.id,
                  attachments:
                    res.userAttachments !== undefined ? [...res.userAttachments] : turn.attachments,
                }
              : turn,
          )
          .concat(assistantTurn);

        chatTurnsRef.current = nextTurns;
        setChatTurns(nextTurns);

        if (res.userAttachments !== undefined && res.userAttachments.length > 0) {
          setThreadAttachments((prev) => {
            const merged = mergeAttachmentsUnique(prev, res.userAttachments ?? []);
            threadAttachmentsRef.current = merged;
            return merged;
          });
        }

        if (
          res.mode === 'clarification_answered' ||
          (res.clarificationAnsweredId !== undefined && res.clarificationAnsweredId !== null)
        ) {
          const refreshTaskId =
            activeThreadRef.current?.kind === 'task' ? activeThreadRef.current.taskId : null;
          if (refreshTaskId !== null) {
            void loadTaskDeliverables(refreshTaskId, true);
          }
          void onRefreshOverview();
        }

        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setChatError(formatUserFacingError(err));
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setSendingChat(false);
        }
      }
    },
    [
      connectionGenRef,
      ensureActiveThreadForAction,
      loadTaskDeliverables,
      loadThreadList,
      onRefreshOverview,
      onUnauthorized,
      preferredIntensity,
      sendingChat,
      session,
      token,
    ],
  );

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSendChat(composerText);
    }
  };

  const handleFollowUpChipClick = (question: string): void => {
    const promptPrefix = `关于「${question}」：`;
    setComposerText((prev) => {
      const trimmed = prev.trim();
      if (trimmed.length === 0) {
        return promptPrefix;
      }
      return `${prev}\n${promptPrefix}`;
    });
    composerInputRef.current?.focus();
  };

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

  // Server-Orchestrated Bind-Before-READY Proposal Dispatch
  const executeProposalDispatch = useCallback(
    async (
      sourceMessageId: string,
      proposalId: string,
      publicDraft: PublicProposalDto,
      attachmentIds: readonly string[],
    ): Promise<void> => {
      if (session === null || !session.canUseFounderDesk || confirmingProposalId !== null) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      let targetThread: FounderThreadSummaryDto | null = activeThreadRef.current;
      if (targetThread === null) {
        try {
          targetThread = await ensureActiveThreadForAction();
        } catch (err: unknown) {
          if (gen !== connectionGenRef.current || isAbortException(err)) {
            return;
          }
          if (err instanceof OpcApiError && err.status === 401) {
            onUnauthorized(gen);
            return;
          }
          setDraftErrorByProposal((prev) => ({
            ...prev,
            [proposalId]: { message: formatUserFacingError(err), retryable: true },
          }));
          return;
        }
      }

      if (targetThread === null || gen !== connectionGenRef.current) {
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

      confirmAbortRef.current?.abort();
      const controller = new AbortController();
      confirmAbortRef.current = controller;
      setConfirmingProposalId(proposalId);

      try {
        const res = await dispatchProposalInThreadApi(
          currentToken,
          targetThread.threadId,
          {
            sourceMessageId,
            proposalId,
            draft: publicDraft,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          },
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }

        // Update the source proposal card with the server dispatch snapshot.
        const nextTurns = chatTurnsRef.current.map((turn) =>
          turn.id === sourceMessageId || turn.proposalId === proposalId
            ? { ...turn, dispatch: res.dispatch }
            : turn,
        );
        chatTurnsRef.current = nextTurns;
        setChatTurns(nextTurns);

        // Clear any pending ready upload chips that were carried into the dispatched task.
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

        // Refresh overview & thread list, select the new Task on the right, and switch to its dedicated thread!
        setTaskFilter('all');
        setSelectedTaskId(res.taskId);
        void onRefreshOverview();
        void loadThreadList(threadSearchQueryRef.current, 0, false);
        void openThreadById(res.taskThreadId);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: {
            message: formatUserFacingError(err),
            retryable: true,
          },
        }));
      } finally {
        if (confirmAbortRef.current === controller) {
          confirmAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setConfirmingProposalId((curr) => (curr === proposalId ? null : curr));
        }
      }
    },
    [
      confirmingProposalId,
      connectionGenRef,
      ensureActiveThreadForAction,
      loadThreadList,
      onRefreshOverview,
      onUnauthorized,
      openThreadById,
      session,
      token,
    ],
  );

  const handleConfirmProposal = useCallback(
    async (turn: ChatTurnItem): Promise<void> => {
      if (
        turn.proposalId === undefined ||
        turn.draft === undefined ||
        session === null ||
        !session.canUseFounderDesk ||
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
              '当前方案存在不可用能力或角色缺口，禁止直接派发，请先按替代建议生成可执行方案后再确认。',
            retryable: false,
          },
        }));
        return;
      }
      const draft = turn.draft;
      const trimmedTitle = draft.title.trim();
      const trimmedGoal = draft.goal.trim();
      const criteria = draft.acceptanceCriteriaText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const cleanedSteps = draft.steps.map((step) => ({
        title: step.title.trim(),
        intensity: step.intensity ?? draft.intensity,
        dependsOnStepIndexes: [...step.dependsOnStepIndexes],
      }));

      if (trimmedTitle.length === 0 || trimmedGoal.length === 0) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: { message: '请先填写任务名称和核心目标。', retryable: false },
        }));
        return;
      }
      if (criteria.length === 0) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: {
            message: '请至少填写一条验收标准（每行一条）。',
            retryable: false,
          },
        }));
        return;
      }
      if (cleanedSteps.length === 0 || cleanedSteps.some((s) => s.title.length === 0)) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: { message: '请确保每个执行步骤都有清晰的名称。', retryable: false },
        }));
        return;
      }

      const publicDraft: PublicProposalDto = {
        title: trimmedTitle,
        goal: trimmedGoal,
        acceptanceCriteria: criteria,
        orgName: draft.orgName,
        intensity: draft.intensity,
        steps: cleanedSteps,
      };

      await executeProposalDispatch(
        turn.id,
        proposalId,
        publicDraft,
        proposalCandidateAttachmentIds,
      );
    },
    [confirmingProposalId, executeProposalDispatch, proposalCandidateAttachmentIds, session],
  );

  const handleRetryServerDispatch = useCallback(
    async (turn: ChatTurnItem): Promise<void> => {
      if (isProposalTurnBlocked(turn)) {
        if (turn.proposalId !== undefined) {
          setDraftErrorByProposal((prev) => ({
            ...prev,
            [turn.proposalId!]: {
              message:
                '当前方案存在不可用能力或角色缺口，禁止直接派发，请先按替代建议生成可执行方案后再确认。',
              retryable: false,
            },
          }));
        }
        return;
      }
      if (turn.dispatch === undefined) {
        await handleConfirmProposal(turn);
        return;
      }
      await executeProposalDispatch(
        turn.id,
        turn.dispatch.proposalId,
        turn.dispatch.publicProposal,
        turn.dispatch.attachmentIds,
      );
    },
    [executeProposalDispatch, handleConfirmProposal],
  );

  // Per-step review action bound to expectedResultId
  const handleVerifyStep = useCallback(
    async (
      taskId: string,
      step: TaskDeliverableStepUserDto,
      verdict: 'PASS' | 'RETRY' | 'FAIL',
    ): Promise<void> => {
      if (verifyingStepId !== null || taskActionBusyId !== null) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setVerifyingStepId(step.stepId);

      const resultSuffix = step.resultId ?? step.stepId;
      const evidenceRef = `founder-desk:${verdict.toLowerCase()}:${resultSuffix}`;
      const trimmedNotes = (reviewNotesByStepIdRef.current[step.stepId] ?? '').trim();

      try {
        await verifyStepApi(currentToken, step.stepId, verdict, evidenceRef, {
          ...(step.resultId !== null ? { expectedResultId: step.resultId } : {}),
          ...(trimmedNotes.length > 0 ? { notes: trimmedNotes } : {}),
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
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
                ? '已将修改意见发给 AI，正在按你的要求重新调整...'
                : '已退回该步骤重新处理。'
              : '已将该步骤标记为失败。';
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'info', text: okMessage },
        }));
        await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '交付结果已更新，请先查看最新内容再确认。' },
          }));
          await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setVerifyingStepId((curr) => (curr === step.stepId ? null : curr));
        }
      }
    },
    [
      connectionGenRef,
      loadTaskDeliverables,
      onRefreshOverview,
      onUnauthorized,
      taskActionBusyId,
      token,
      verifyingStepId,
    ],
  );

  // Task-level transition: Start (READY), Complete (COMPLETED), Terminate (FAILED)
  const handleTaskTransition = useCallback(
    async (
      taskId: string,
      targetStatus: 'READY' | 'COMPLETED' | 'FAILED',
      expectedVersion: number,
    ): Promise<void> => {
      if (taskActionBusyId !== null || verifyingStepId !== null) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setTaskActionBusyId(taskId);

      const reason =
        targetStatus === 'READY'
          ? '创始人在用户工作台启动任务'
          : targetStatus === 'COMPLETED'
            ? '创始人在用户工作台确认结案'
            : '创始人在用户工作台终止任务';

      try {
        await transitionTaskApi(currentToken, taskId, targetStatus, expectedVersion, {
          reason,
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        const okMessage =
          targetStatus === 'READY'
            ? '任务已派发，等待 AI 接单执行。'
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
        await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '任务状态刚刚发生了变化，已为你刷新最新进度。' },
          }));
          await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setTaskActionBusyId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [
      connectionGenRef,
      loadTaskDeliverables,
      loadThreadList,
      onRefreshOverview,
      onUnauthorized,
      taskActionBusyId,
      token,
      verifyingStepId,
    ],
  );

  // High-risk approval via opaque server reviewRef
  const handleApproveDecision = useCallback(
    async (item: PendingApprovalDto): Promise<void> => {
      if (approvingId !== null) {
        return;
      }
      if (item.businessPreview?.incomplete === true) {
        const missingList = item.businessPreview.missingTerms ?? [];
        const missingSuffix =
          missingList.length > 0 ? `（缺失条款：${missingList.join('、')}）` : '';
        setApprovalFeedback({
          tone: 'warn',
          text: `该审批缺少可核验的关键条款${missingSuffix}，禁止从此卡片一键批准，请先核实或退回重提。`,
        });
        return;
      }
      if (item.reviewRef === undefined || item.reviewRef.trim().length === 0) {
        setApprovalFeedback({
          tone: 'warn',
          text: '当前审批信息不完整，请刷新页面后重试。',
        });
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setApprovingId(item.approvalId);
      setApprovalFeedback(null);

      try {
        await approvePendingActionByReviewRef(currentToken, item.approvalId, item.reviewRef, {
          reason: '创始人在用户工作台同意执行',
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        setApprovalFeedback({ tone: 'info', text: '已同意执行该项待决策操作。' });
        await onRefreshOverview();
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setApprovalFeedback({
            tone: 'warn',
            text: '该审批请求内容已变更或已过期，已为你刷新最新列表。',
          });
          await onRefreshOverview();
          return;
        }
        setApprovalFeedback({ tone: 'warn', text: formatUserFacingError(err) });
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setApprovingId((curr) => (curr === item.approvalId ? null : curr));
        }
      }
    },
    [approvingId, connectionGenRef, onRefreshOverview, onUnauthorized, token],
  );

  const resolveTaskVersionForControl = useCallback(
    async (
      taskId: string,
      expectedVersionOverride: number | undefined,
      signal: AbortSignal,
    ): Promise<number> => {
      if (expectedVersionOverride !== undefined) {
        return expectedVersionOverride;
      }
      const fresh = await fetchTaskDeliverablesUser(token, taskId, signal);
      setDeliverablesByTask((prev) => ({
        ...prev,
        [taskId]: fresh,
      }));
      return fresh.version;
    },
    [token],
  );

  const handlePauseOrResumeTask = useCallback(
    async (
      taskId: string,
      action: 'pause' | 'resume',
      expectedVersionOverride?: number,
    ): Promise<void> => {
      if (
        taskActionBusyId !== null ||
        verifyingStepId !== null ||
        answeringClarificationId !== null ||
        companyStopped ||
        token.trim().length === 0
      ) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setTaskActionBusyId(taskId);
      setConfirmCancelTaskId((curr) => (curr === taskId ? null : curr));

      try {
        const expectedVersion = await resolveTaskVersionForControl(
          taskId,
          expectedVersionOverride,
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        if (action === 'pause') {
          await pauseTaskInDeskApi(
            currentToken,
            taskId,
            {
              expectedVersion,
              reason: '创始人在用户工作台暂停任务',
              idempotencyKey: newIdempotencyKey(),
            },
            controller.signal,
          );
        } else {
          await resumeTaskInDeskApi(
            currentToken,
            taskId,
            {
              expectedVersion,
              idempotencyKey: newIdempotencyKey(),
            },
            controller.signal,
          );
        }
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: {
            tone: 'info',
            text:
              action === 'pause'
                ? '任务已暂停执行，你可随时点击「继续执行」恢复推进。'
                : '任务已恢复执行，AI 将继续按当前方案推进。',
          },
        }));
        await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '任务状态刚刚发生了变化，已为你刷新最新进度。' },
          }));
          await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setTaskActionBusyId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [
      answeringClarificationId,
      companyStopped,
      connectionGenRef,
      loadTaskDeliverables,
      loadThreadList,
      onRefreshOverview,
      onUnauthorized,
      resolveTaskVersionForControl,
      taskActionBusyId,
      token,
      verifyingStepId,
    ],
  );

  const handleConfirmCancelTask = useCallback(
    async (
      taskId: string,
      expectedVersionOverride?: number,
      reasonOverride?: string,
    ): Promise<void> => {
      if (
        taskActionBusyId !== null ||
        verifyingStepId !== null ||
        answeringClarificationId !== null ||
        companyStopped ||
        token.trim().length === 0
      ) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setTaskActionBusyId(taskId);

      const trimmedReason =
        (reasonOverride ?? cancelReasonByTaskRef.current[taskId] ?? '').trim() ||
        '创始人在用户工作台取消任务';

      try {
        const expectedVersion = await resolveTaskVersionForControl(
          taskId,
          expectedVersionOverride,
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        const receipt = await cancelTaskInDeskApi(
          currentToken,
          taskId,
          {
            expectedVersion,
            reason: trimmedReason,
            idempotencyKey: newIdempotencyKey(),
          },
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        setConfirmCancelTaskId((curr) => (curr === taskId ? null : curr));
        setConfirmCancelSuggestionTurnId(null);
        setCancelReasonByTask((prev) => {
          if (!(taskId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[taskId];
          return next;
        });
        setCancelReceiptByTask((prev) => ({
          ...prev,
          [taskId]: receipt,
        }));
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: {
            tone: 'info',
            text: '任务已取消。下方已如实列出中止步骤、保留步骤与外部操作回执。',
          },
        }));
        setSelectedTaskId(taskId);
        if (activeThreadRef.current?.taskId === taskId) {
          activeThreadTaskStatusRef.current = 'CANCELLED';
          setActiveThreadTaskStatus('CANCELLED');
        }
        await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
        void loadThreadList(threadSearchQueryRef.current, 0, false);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '任务状态刚刚发生了变化，已为你刷新最新进度。' },
          }));
          await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setTaskActionBusyId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [
      answeringClarificationId,
      companyStopped,
      connectionGenRef,
      loadTaskDeliverables,
      loadThreadList,
      onRefreshOverview,
      onUnauthorized,
      resolveTaskVersionForControl,
      taskActionBusyId,
      token,
      verifyingStepId,
    ],
  );

  const handleAnswerClarification = useCallback(
    async (clarification: OpenClarificationDto): Promise<void> => {
      if (
        answeringClarificationId !== null ||
        companyStopped ||
        session === null ||
        !session.canUseFounderDesk ||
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
          [clarification.clarificationId]: '请输入你的补充说明，或先在左侧上传所需材料后再提交。',
        }));
        return;
      }

      const gen = connectionGenRef.current;
      const currentToken = token;
      const effectiveAnswer =
        rawAnswer.length > 0 ? rawAnswer : '已上传所需补充材料，请结合附件继续执行。';

      clarificationAbortRef.current?.abort();
      const controller = new AbortController();
      clarificationAbortRef.current = controller;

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
          currentToken,
          clarification.clarificationId,
          {
            answerText: effectiveAnswer,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
            idempotencyKey: newIdempotencyKey(),
          },
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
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

        await Promise.all([loadTaskDeliverables(clarification.taskId, true), onRefreshOverview()]);
        void loadThreadList(threadSearchQueryRef.current, 0, false);
        if (
          activeThreadRef.current?.kind === 'task' &&
          activeThreadRef.current.taskId === clarification.taskId
        ) {
          void openThreadById(activeThreadRef.current.threadId, {
            silent: true,
            preserveUploads: true,
          });
        }
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setClarificationErrorById((prev) => ({
          ...prev,
          [clarification.clarificationId]: formatUserFacingError(err),
        }));
      } finally {
        if (clarificationAbortRef.current === controller) {
          clarificationAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setAnsweringClarificationId((curr) =>
            curr === clarification.clarificationId ? null : curr,
          );
        }
      }
    },
    [
      answeringClarificationId,
      companyStopped,
      connectionGenRef,
      loadTaskDeliverables,
      loadThreadList,
      onRefreshOverview,
      onUnauthorized,
      openThreadById,
      session,
      token,
    ],
  );

  const handleRequestFreshRevisionPreview = useCallback(
    (turn: ChatTurnItem, targetTaskId: string | null): void => {
      const rev = turn.planRevision;
      if (rev === undefined || rev === null) {
        return;
      }
      const summaryExcerpt = rev.summary.trim();
      const prompt =
        summaryExcerpt.length > 0
          ? `当前计划已更新，请基于最新计划版本重新生成「${summaryExcerpt}」的方案变更预览。`
          : '当前计划已更新，请基于最新计划版本重新生成最新的方案变更预览。';
      if (targetTaskId !== null) {
        setSelectedTaskId(targetTaskId);
      }
      const hasUploading = pendingUploadsRef.current.some((item) => item.status === 'uploading');
      if (session !== null && session.canUseFounderDesk && !sendingChat && !hasUploading) {
        void handleSendChat(prompt, targetTaskId ?? undefined);
        return;
      }
      setComposerText(prompt);
      composerInputRef.current?.focus();
    },
    [handleSendChat, sendingChat, session],
  );

  const handleRequestAlternativeProposal = useCallback(
    (turn: ChatTurnItem): void => {
      const blockers = turn.capabilityBlockers ?? [];
      const altSnippets = blockers.flatMap((b) => getCapabilityBlockerAlternatives(b)).slice(0, 3);
      const prompt =
        altSnippets.length > 0
          ? `请避开当前不可用的能力，结合替代建议（${altSnippets.join('；')}）重新生成一份可直接派发执行的可行方案。`
          : '请避开当前不可用的工具或角色能力，重新生成一份当前可直接派发执行的可行替代方案。';
      const hasUploading = pendingUploadsRef.current.some((item) => item.status === 'uploading');
      if (session !== null && session.canUseFounderDesk && !sendingChat && !hasUploading) {
        void handleSendChat(prompt, turn.focusTaskId);
        return;
      }
      setComposerText(prompt);
      composerInputRef.current?.focus();
    },
    [handleSendChat, sendingChat, session],
  );

  const handleApplyPlanRevision = useCallback(
    async (turn: ChatTurnItem): Promise<void> => {
      const revision = turn.planRevision;
      if (
        revision === undefined ||
        revision === null ||
        replanningTurnId !== null ||
        companyStopped ||
        session === null ||
        !session.canUseFounderDesk ||
        token.trim().length === 0
      ) {
        return;
      }

      const targetTaskId = resolveRevisionTargetTaskId(
        revision,
        turn.focusTaskId,
        activeThreadRef.current?.kind === 'task' ? activeThreadRef.current.taskId : null,
        selectedTaskId,
      );

      if (targetTaskId === null) {
        setReplanErrorByTurnId((prev) => ({
          ...prev,
          [turn.id]: '未定位到需要调整的任务，请先点击右侧对应任务或进入该任务会话。',
        }));
        return;
      }

      if (!hasValidRevisionBaseVersions(revision)) {
        setStaleReplanByTurnId((prev) => ({
          ...prev,
          [turn.id]: true,
        }));
        setReplanErrorByTurnId((prev) => ({
          ...prev,
          [turn.id]: '该方案变更建议基于旧版本生成，当前计划已更新，请重新生成最新变更预览',
        }));
        return;
      }

      const loadedDeliverable = deliverablesByTaskRef.current[targetTaskId];
      const loadedTask = tasksById.get(targetTaskId);
      const currentPlanVersion = loadedDeliverable?.planVersion ?? loadedTask?.planVersion;
      if (currentPlanVersion !== undefined && currentPlanVersion !== revision.basePlanVersion) {
        setStaleReplanByTurnId((prev) => ({
          ...prev,
          [turn.id]: true,
        }));
        setReplanErrorByTurnId((prev) => ({
          ...prev,
          [turn.id]: '该方案变更建议基于旧版本生成，当前计划已更新，请重新生成最新变更预览',
        }));
        return;
      }

      const gen = connectionGenRef.current;
      const currentToken = token;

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
          currentToken,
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

        if (gen !== connectionGenRef.current || controller.signal.aborted) {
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
        setTaskFilter('all');
        setSelectedTaskId(targetTaskId);
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [targetTaskId]: {
            tone: 'info',
            text:
              invalidatedCount > 0
                ? `已升级至方案 v${res.planVersion} 并继续执行，同时自动作废 ${invalidatedCount} 项旧待审批事项。`
                : `已升级至方案 v${res.planVersion} 并继续执行。`,
          },
        }));

        await Promise.all([loadTaskDeliverables(targetTaskId, true), onRefreshOverview()]);
        void loadThreadList(threadSearchQueryRef.current, 0, false);
        if (
          activeThreadRef.current?.kind === 'task' &&
          activeThreadRef.current.taskId === targetTaskId
        ) {
          void openThreadById(activeThreadRef.current.threadId, {
            silent: true,
            preserveUploads: true,
          });
        }
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && (err.status === 409 || err.code === 'CONFLICT_CAS')) {
          setStaleReplanByTurnId((prev) => ({
            ...prev,
            [turn.id]: true,
          }));
          setReplanErrorByTurnId((prev) => ({
            ...prev,
            [turn.id]: '该方案变更建议基于旧版本生成，当前计划已更新，请重新生成最新变更预览',
          }));
          await Promise.all([loadTaskDeliverables(targetTaskId, true), onRefreshOverview()]);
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
        if (gen === connectionGenRef.current) {
          setReplanningTurnId((curr) => (curr === turn.id ? null : curr));
        }
      }
    },
    [
      companyStopped,
      connectionGenRef,
      loadTaskDeliverables,
      loadThreadList,
      onRefreshOverview,
      onUnauthorized,
      openThreadById,
      replanningTurnId,
      selectedTaskId,
      session,
      tasksById,
      token,
    ],
  );

  const handleFocusClarificationCard = useCallback(
    (taskId: string, clarificationId: string): void => {
      setTaskFilter('all');
      setSelectedTaskId(taskId);
      window.requestAnimationFrame(() => {
        const inputEl = clarificationInputRefs.current.get(clarificationId);
        if (inputEl !== undefined) {
          inputEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          inputEl.focus();
        }
      });
    },
    [],
  );

  const canUseDesk = session?.canUseFounderDesk ?? false;
  const hasUploadingAttachments = pendingUploads.some((item) => item.status === 'uploading');
  const readyUploadCount = pendingUploads.filter(
    (item) => item.status === 'ready' && item.attachment !== null,
  ).length;
  const canSendMessage =
    canUseDesk &&
    !sendingChat &&
    !hasUploadingAttachments &&
    (composerText.trim().length > 0 || readyUploadCount > 0);

  const lastAssistantTurnId = useMemo(() => {
    for (let i = chatTurns.length - 1; i >= 0; i -= 1) {
      const turn = chatTurns[i];
      if (turn !== undefined && turn.role === 'assistant') {
        return turn.id;
      }
    }
    return null;
  }, [chatTurns]);

  const activeTaskBadge = useMemo(() => {
    if (activeThread?.kind !== 'task') {
      return null;
    }
    if (activeLiveTask !== undefined) {
      return getTaskBusinessBadge(activeLiveTask);
    }
    return getTaskStatusBadge(activeThreadTaskStatus, {
      businessStatus: activeThreadTaskBusinessStatus,
    });
  }, [activeLiveTask, activeThread, activeThreadTaskBusinessStatus, activeThreadTaskStatus]);

  const activeThreadOpenClarifications = useMemo(() => {
    if (activeThread?.kind !== 'task' || activeThread.taskId === null) {
      return [] as readonly OpenClarificationDto[];
    }
    return deliverablesByTask[activeThread.taskId]?.openClarifications ?? [];
  }, [activeThread, deliverablesByTask]);

  const resolveStepDisplayName = useCallback(
    (taskId: string | null | undefined, stepKey: string): string => {
      if (taskId === null || taskId === undefined) {
        return stepKey;
      }
      const task = tasksById.get(taskId);
      const matched = task?.steps.find((s) => s.stepKey === stepKey);
      if (matched !== undefined && matched.title.trim().length > 0) {
        return matched.title;
      }
      return stepKey;
    },
    [tasksById],
  );

  const renderTaskDetailSection = (
    taskId: string,
    taskTitle: string,
    deliverables: TaskDeliverablesUserDto | undefined,
    isLoadingDeliverables: boolean,
    deliverableError: string | undefined,
    taskNotice: { readonly tone: 'info' | 'warn'; readonly text: string } | undefined,
  ) => {
    const isTaskThreadActive =
      activeThread?.kind === 'task' && activeThread.taskId === taskId;
    const cancelReceipt = cancelReceiptByTask[taskId];
    const isCancelConfirming = confirmCancelTaskId === taskId;
    const isNonTerminal =
      deliverables !== undefined && !isTerminalTaskStatus(deliverables.status);
    const taskControlBusy =
      taskActionBusyId !== null ||
      verifyingStepId !== null ||
      answeringClarificationId !== null ||
      companyStopped;
    const openClarifications = deliverables?.openClarifications ?? [];
    const supersededSteps = deliverables?.supersededSteps ?? [];

    return (
      <div className="founder-task-detail">
        {taskNotice !== undefined && (
          <div className={taskNotice.tone === 'info' ? 'banner-info' : 'banner-warn'}>
            {taskNotice.text}
          </div>
        )}

        {deliverableError !== undefined && <div className="banner-warn">{deliverableError}</div>}

        {isLoadingDeliverables ? (
          <div className="empty-state">正在加载任务详情与交付成果...</div>
        ) : deliverables !== undefined ? (
          <>
            {/* Plan Version, Actual Cost & Control Bar */}
            <div className="fw-task-summary-bar">
              <div className="fw-task-summary-metrics">
                <span className="pill pill-muted fw-mini-badge">
                  当前计划版本：v{deliverables.planVersion ?? 1}
                </span>
                {deliverables.actualCostUsdFormatted !== undefined &&
                  deliverables.actualCostUsdFormatted !== null &&
                  deliverables.actualCostUsdFormatted.trim().length > 0 && (
                    <span className="fw-cost-badge">
                      实际费用：<strong>{deliverables.actualCostUsdFormatted}</strong>
                    </span>
                  )}
                {deliverables.paused === true && (
                  <span className="pill pill-amber fw-mini-badge">已暂停</span>
                )}
              </div>

              {isNonTerminal && (
                <div className="fw-task-controls-bar">
                  {deliverables.paused === true ? (
                    <button
                      type="button"
                      className="btn btn-emerald btn-sm"
                      disabled={taskControlBusy}
                      onClick={() =>
                        void handlePauseOrResumeTask(
                          deliverables.taskId,
                          'resume',
                          deliverables.version,
                        )
                      }
                    >
                      {taskActionBusyId === deliverables.taskId ? '处理中...' : '继续执行'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={taskControlBusy}
                      onClick={() =>
                        void handlePauseOrResumeTask(
                          deliverables.taskId,
                          'pause',
                          deliverables.version,
                        )
                      }
                    >
                      {taskActionBusyId === deliverables.taskId ? '处理中...' : '暂停任务'}
                    </button>
                  )}

                  {!isCancelConfirming && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={taskControlBusy}
                      onClick={() => setConfirmCancelTaskId(deliverables.taskId)}
                    >
                      取消任务
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Inline Two-Click Cancel Confirmation */}
            {isNonTerminal && isCancelConfirming && (
              <div className="fw-cancel-confirm-box" role="region" aria-label="确认取消任务">
                <div className="fw-cancel-confirm-title">确认取消该任务？</div>
                <div className="fw-cancel-confirm-copy">
                  取消后将安全中止尚未完成的步骤并作废旧的待审批事项；已完成步骤与已执行的外部操作不会被撤销，取消后将展示如实回执。
                </div>
                <input
                  type="text"
                  className="fw-cancel-reason-input"
                  placeholder="可选：填写取消原因（如：需求方向调整）"
                  value={cancelReasonByTask[deliverables.taskId] ?? ''}
                  disabled={taskControlBusy}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setCancelReasonByTask((prev) => ({
                      ...prev,
                      [deliverables.taskId]: nextVal,
                    }));
                  }}
                />
                <div className="fw-cancel-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={taskControlBusy}
                    onClick={() =>
                      void handleConfirmCancelTask(deliverables.taskId, deliverables.version)
                    }
                  >
                    {taskActionBusyId === deliverables.taskId ? '正在取消...' : '确认取消任务'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={taskActionBusyId === deliverables.taskId}
                    onClick={() => setConfirmCancelTaskId(null)}
                  >
                    先不取消
                  </button>
                </div>
              </div>
            )}

            {/* Factual Cancellation Receipt */}
            {cancelReceipt !== undefined && (
              <div className="fw-cancel-receipt" role="status">
                <div className="fw-cancel-receipt-head">任务取消回执（真实执行记录）</div>
                <div className="fw-cancel-receipt-grid">
                  <div>
                    <span className="founder-detail-label">已中止步骤：</span>
                    <span>
                      {(cancelReceipt.cancelledStepKeys?.length ?? 0) > 0
                        ? cancelReceipt.cancelledStepKeys!
                            .map((k) => resolveStepDisplayName(taskId, k))
                            .join('、')
                        : '无'}
                    </span>
                  </div>
                  <div>
                    <span className="founder-detail-label">已完成并保留的步骤：</span>
                    <span>
                      {(cancelReceipt.alreadyCompletedStepKeys?.length ?? 0) > 0
                        ? cancelReceipt.alreadyCompletedStepKeys!
                            .map((k) => resolveStepDisplayName(taskId, k))
                            .join('、')
                        : '无'}
                    </span>
                  </div>
                  {mergeCancelExternalActions(cancelReceipt).length > 0 && (
                    <div className="fw-cancel-receipt-warn">
                      <span className="founder-detail-label">
                        已确认执行的外部操作（未自动撤销）：
                      </span>
                      <ul>
                        {mergeCancelExternalActions(cancelReceipt).map((label, idx) => (
                          <li key={`${taskId}-ext-ok-${idx}`}>{label}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {(cancelReceipt.unresolvedExternalActions?.length ?? 0) > 0 && (
                    <div className="fw-cancel-receipt-warn">
                      <span className="founder-detail-label">状态待核实的外部操作：</span>
                      <ul>
                        {cancelReceipt.unresolvedExternalActions!.map((item, idx) => (
                          <li key={`${taskId}-ext-un-${idx}`}>
                            {formatCancelExternalActionItem(item)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {(cancelReceipt.invalidatedApprovalIds?.length ?? 0) > 0 && (
                    <div>
                      <span className="founder-detail-label">已自动作废待审批：</span>
                      <span>{cancelReceipt.invalidatedApprovalIds!.length} 项</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Paused / Blocked Task-Level Banners */}
            {deliverables.paused === true &&
              deliverables.pausedReason !== undefined &&
              deliverables.pausedReason !== null &&
              deliverables.pausedReason.trim().length > 0 && (
                <div className="banner-warn">任务已暂停：{deliverables.pausedReason}</div>
              )}

            {deliverables.blockedReason !== undefined &&
              deliverables.blockedReason !== null &&
              deliverables.blockedReason.trim().length > 0 && (
                <div className="fw-step-blocked-callout" role="alert">
                  <strong>任务当前已阻塞：</strong>
                  <span>{deliverables.blockedReason}</span>
                </div>
              )}

            {/* 3-Item Live Status Narrative (strictly from persisted statusNarrative) */}
            {deliverables.statusNarrative !== undefined &&
              deliverables.statusNarrative !== null && (
                <div className="fw-narrative-grid" aria-label="任务实时进展摘要">
                  <div className="fw-narrative-item">
                    <div className="fw-narrative-label">已完成</div>
                    <div className="fw-narrative-text">
                      {deliverables.statusNarrative.completedSummary}
                    </div>
                  </div>
                  <div
                    className={`fw-narrative-item ${
                      deliverables.statusNarrative.blockedSummary !== null &&
                      deliverables.statusNarrative.blockedSummary.trim().length > 0
                        ? 'fw-narrative-blocked'
                        : ''
                    }`}
                  >
                    <div className="fw-narrative-label">当前卡点</div>
                    <div className="fw-narrative-text">
                      {deliverables.statusNarrative.blockedSummary !== null &&
                      deliverables.statusNarrative.blockedSummary.trim().length > 0
                        ? deliverables.statusNarrative.blockedSummary
                        : '暂无卡点'}
                    </div>
                  </div>
                  <div className="fw-narrative-item">
                    <div className="fw-narrative-label">下一步</div>
                    <div className="fw-narrative-text">
                      {deliverables.statusNarrative.nextSummary}
                    </div>
                  </div>
                </div>
              )}

            {/* Inline Agent Clarification Cards */}
            {openClarifications.length > 0 && (
              <div className="fw-clarification-list">
                {openClarifications.map((clar) => {
                  const draftVal = clarificationDraftById[clar.clarificationId] ?? '';
                  const attachReadyChecked =
                    clarificationAttachReadyById[clar.clarificationId] !== false;
                  const isSubmittingClar = answeringClarificationId === clar.clarificationId;
                  const clarError = clarificationErrorById[clar.clarificationId];
                  const clarDisabled =
                    answeringClarificationId !== null || companyStopped || !canUseDesk;

                  return (
                    <div
                      key={clar.clarificationId}
                      className="fw-clarification-card"
                      role="region"
                      aria-label="需要你补充信息才能继续"
                    >
                      <div className="fw-clarification-head">
                        <div className="fw-clarification-head-left">
                          <span className="pill pill-amber">需要你补充信息才能继续</span>
                          <strong className="fw-clarification-step">{clar.stepTitle}</strong>
                          <span className="pill pill-muted fw-mini-badge">
                            方案 v{clar.planVersion}
                          </span>
                        </div>
                        {clar.createdAtIso.trim().length > 0 && (
                          <span className="founder-deliverable-time">
                            {formatChineseTime(clar.createdAtIso)}
                          </span>
                        )}
                      </div>

                      <div className="fw-clarification-question">{clar.question}</div>

                      {clar.rationale.trim().length > 0 && (
                        <div className="fw-clarification-meta-row">
                          <span className="founder-detail-label">为什么这会影响执行：</span>
                          <span>{clar.rationale}</span>
                        </div>
                      )}

                      {clar.options.length > 0 && (
                        <div className="fw-clarification-options">
                          <div className="founder-detail-label">可快速选择或点击填入：</div>
                          <div className="founder-starter-chips">
                            {clar.options.map((opt, optIdx) => (
                              <button
                                key={`${clar.clarificationId}-opt-${optIdx}`}
                                type="button"
                                className="founder-chip founder-chip-followup"
                                disabled={clarDisabled}
                                onClick={() => {
                                  setClarificationDraftById((prev) => ({
                                    ...prev,
                                    [clar.clarificationId]:
                                      (prev[clar.clarificationId] ?? '').trim().length > 0
                                        ? `${prev[clar.clarificationId]}\n${opt}`
                                        : opt,
                                  }));
                                  clarificationInputRefs.current.get(clar.clarificationId)?.focus();
                                }}
                              >
                                {opt}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {clar.requiredMaterials.length > 0 && (
                        <div className="fw-clarification-materials">
                          <span className="founder-detail-label">建议补充的材料：</span>
                          <span>{clar.requiredMaterials.join('、')}</span>
                        </div>
                      )}

                      {clar.resumeHint.trim().length > 0 && (
                        <div className="fw-clarification-meta-row">
                          <span className="founder-detail-label">回答后如何继续：</span>
                          <span>{clar.resumeHint}</span>
                        </div>
                      )}

                      <textarea
                        ref={(el) => {
                          if (el !== null) {
                            clarificationInputRefs.current.set(clar.clarificationId, el);
                          } else {
                            clarificationInputRefs.current.delete(clar.clarificationId);
                          }
                        }}
                        className="founder-review-textarea"
                        rows={3}
                        disabled={clarDisabled}
                        value={draftVal}
                        placeholder="请输入你的补充说明或决策；如需上传材料，可先在左侧添加素材后勾选随回答附带..."
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setClarificationDraftById((prev) => ({
                            ...prev,
                            [clar.clarificationId]: nextVal,
                          }));
                        }}
                      />

                      {readyUploadCount > 0 && (
                        <label className="fw-clarification-attach-check">
                          <input
                            type="checkbox"
                            checked={attachReadyChecked}
                            disabled={clarDisabled}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setClarificationAttachReadyById((prev) => ({
                                ...prev,
                                [clar.clarificationId]: checked,
                              }));
                            }}
                          />
                          <span>同时附带左侧输入框已上传的 {readyUploadCount} 个素材</span>
                        </label>
                      )}

                      {clarError !== undefined && (
                        <div className="banner-warn">{clarError}</div>
                      )}

                      <div className="founder-step-actions">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={clarDisabled}
                          onClick={() => void handleAnswerClarification(clar)}
                        >
                          {isSubmittingClar ? '提交中...' : '提交回答并继续执行'}
                        </button>
                        {canUseDesk && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={clarDisabled}
                            onClick={() => fileInputRef.current?.click()}
                          >
                            + 上传补充材料
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {deliverables.goal.trim().length > 0 && (
              <div className="founder-detail-section">
                <div className="founder-detail-label">核心目标</div>
                <div className="founder-detail-text">{deliverables.goal}</div>
              </div>
            )}

            {deliverables.acceptanceCriteria.length > 0 && (
              <div className="founder-detail-section">
                <div className="founder-detail-label">验收标准</div>
                <ul className="founder-criteria-list">
                  {deliverables.acceptanceCriteria.map((criterion, idx) => (
                    <li key={`${taskId}-ac-${idx}`}>{criterion}</li>
                  ))}
                </ul>
              </div>
            )}

            {deliverables.inputAttachments !== undefined &&
              deliverables.inputAttachments.length > 0 && (
                <div className="founder-detail-section">
                  <div className="founder-detail-label">
                    任务素材（{deliverables.inputAttachments.length}）
                  </div>
                  <div className="fw-media-grid">
                    {deliverables.inputAttachments.map((att) => (
                      <MediaAttachmentCard
                        key={att.attachmentId}
                        attachment={att}
                        token={token}
                        connectionGenRef={connectionGenRef}
                        onUnauthorized={onUnauthorized}
                        variant="input"
                      />
                    ))}
                  </div>
                </div>
              )}

            {deliverables.waitingReason !== null && deliverables.waitingReason.trim().length > 0 ? (
              <div className="banner-info">{deliverables.waitingReason}</div>
            ) : deliverables.status === 'READY' ? (
              <div className="banner-info">已派发，正在等待 AI 接单开始处理。</div>
            ) : null}

            <div className="founder-step-deliverables">
              {deliverables.steps.map((step, index) => {
                const stepBadge = getStepBusinessBadge(step);
                const isStepBusy = verifyingStepId === step.stepId;
                const stepNotes = reviewNotesByStepId[step.stepId] ?? '';
                const hasStepNotes = stepNotes.trim().length > 0;
                const isFocusedForDiscussion = focusedReview?.stepId === step.stepId;
                const reviewActionDisabled =
                  verifyingStepId !== null || taskActionBusyId !== null || companyStopped;
                const stepMedia = step.mediaDeliverables ?? [];
                const hasMediaDeliverables = stepMedia.length > 0;
                const stepSources = step.sources ?? [];
                const stepChecks = step.acceptanceChecks ?? [];
                const stepLimitations = step.limitations ?? [];
                const stepDiagnostics = step.diagnostics ?? null;

                return (
                  <div key={step.stepId} className="founder-deliverable-card">
                    <div className="founder-deliverable-head">
                      <div className="founder-deliverable-title">
                        <span className="founder-step-num">{index + 1}</span>
                        <strong>{step.title}</strong>
                      </div>
                      <span className={`pill ${stepBadge.pillClass}`}>{stepBadge.label}</span>
                    </div>

                    {step.submittedAtIso !== null && (
                      <div className="founder-deliverable-time">
                        交付时间：{formatChineseTime(step.submittedAtIso)}
                      </div>
                    )}

                    {step.blockedNextAction !== undefined &&
                      step.blockedNextAction !== null &&
                      step.blockedNextAction.trim().length > 0 && (
                        <div className="fw-step-blocked-callout" role="alert">
                          <strong>当前步骤已阻塞 · 下一步建议：</strong>
                          <span>{step.blockedNextAction}</span>
                        </div>
                      )}

                    {step.summary !== null && step.summary.trim().length > 0 && (
                      <div className="founder-deliverable-summary">
                        <div className="founder-detail-label">成果摘要</div>
                        <MarkdownView content={step.summary} className="md-view-compact" />
                      </div>
                    )}

                    {step.deliverableText !== null && step.deliverableText.trim().length > 0 ? (
                      <div className="founder-deliverable-reader">
                        <div className="founder-detail-label">交付正文</div>
                        <div className="founder-prose-box">
                          <MarkdownView content={step.deliverableText} />
                        </div>
                        {step.deliverableTruncated && (
                          <div className="founder-hint-muted">
                            内容较长，以上已展示核心正文片段。
                          </div>
                        )}
                      </div>
                    ) : step.deliverableUnavailableReason !== null &&
                      !(
                        hasMediaDeliverables && step.deliverableUnavailableReason === 'no_artifact'
                      ) ? (
                      <div className="founder-hint-muted">
                        {formatUnavailableDeliverableMessage(step.deliverableUnavailableReason)}
                      </div>
                    ) : step.reviewStatus === 'NONE' && !hasMediaDeliverables ? (
                      <div className="founder-hint-muted">
                        暂未生成交付成果，完成后将自动展示在这里。
                      </div>
                    ) : null}

                    {hasMediaDeliverables && (
                      <div className="fw-step-media-section">
                        <div className="founder-detail-label">
                          交付成品文件（{stepMedia.length}）
                        </div>
                        <div className="fw-media-list">
                          {stepMedia.map((att) => (
                            <MediaAttachmentCard
                              key={att.attachmentId}
                              attachment={att}
                              token={token}
                              connectionGenRef={connectionGenRef}
                              onUnauthorized={onUnauthorized}
                              variant="deliverable"
                            />
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Sources & Citations */}
                    {stepSources.length > 0 && (
                      <div className="fw-sources-section">
                        <div className="founder-detail-label">
                          来源与引用证据（{stepSources.length}）
                        </div>
                        <div className="fw-sources-list">
                          {stepSources.map((source, sIdx) => {
                            const kindBadge = formatSourceKindBadge(source.kind);
                            return (
                              <div key={`${step.stepId}-src-${source.id}-${sIdx}`} className="fw-source-item">
                                <div className="fw-source-head">
                                  <span className={`pill fw-mini-badge ${kindBadge.pillClass}`}>
                                    {kindBadge.label}
                                  </span>
                                  <strong className="fw-source-title">{source.title}</strong>
                                  {source.version !== undefined && source.version !== null && (
                                    <span className="fw-source-meta">v{source.version}</span>
                                  )}
                                  {source.timestampIso !== undefined &&
                                    source.timestampIso !== null &&
                                    source.timestampIso.trim().length > 0 && (
                                      <span className="fw-source-meta">
                                        {formatChineseTime(source.timestampIso)}
                                      </span>
                                    )}
                                </div>
                                {source.sourceRef !== undefined &&
                                  source.sourceRef !== null &&
                                  source.sourceRef.trim().length > 0 &&
                                  source.sourceRef.trim() !== source.title.trim() && (
                                    <div className="fw-source-ref">来源标识：{source.sourceRef}</div>
                                  )}
                                {source.excerptSummary !== undefined &&
                                  source.excerptSummary !== null &&
                                  source.excerptSummary.trim().length > 0 && (
                                    <div className="fw-source-excerpt">{source.excerptSummary}</div>
                                  )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Acceptance Criteria Checks */}
                    {stepChecks.length > 0 && (
                      <div className="fw-checks-section">
                        <div className="founder-detail-label">验收标准核验</div>
                        <div className="fw-checks-list">
                          {stepChecks.map((check, cIdx) => {
                            const checkBadge = formatAcceptanceCheckBadge(check.status);
                            return (
                              <div
                                key={`${step.stepId}-chk-${cIdx}`}
                                className={`fw-check-item ${checkBadge.className}`}
                              >
                                <div className="fw-check-top">
                                  <span className="fw-check-badge">
                                    {checkBadge.icon} {checkBadge.label}
                                  </span>
                                  <span className="fw-check-criterion">{check.criterion}</span>
                                </div>
                                {check.detail.trim().length > 0 && (
                                  <div className="fw-check-detail">{check.detail}</div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Known Limitations / Unfinished Items */}
                    {stepLimitations.length > 0 && (
                      <div className="fw-limitations-section">
                        <div className="founder-detail-label">已知限制 / 未完成事项</div>
                        <ul className="fw-limitations-list">
                          {stepLimitations.map((limitation, lIdx) => (
                            <li key={`${step.stepId}-lim-${lIdx}`}>{limitation}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Step Plan Version & Cost Footer + Collapsed Technical Diagnostics */}
                    {(step.planVersion !== undefined ||
                      (step.actualCostUsdFormatted !== undefined &&
                        step.actualCostUsdFormatted !== null &&
                        step.actualCostUsdFormatted.trim().length > 0)) && (
                      <div className="fw-step-footer-meta">
                        {step.planVersion !== undefined && <span>方案 v{step.planVersion}</span>}
                        {step.actualCostUsdFormatted !== undefined &&
                          step.actualCostUsdFormatted !== null &&
                          step.actualCostUsdFormatted.trim().length > 0 && (
                            <span>实际费用：{step.actualCostUsdFormatted}</span>
                          )}
                      </div>
                    )}

                    {stepDiagnostics !== null && (
                      <details className="fw-diagnostics-drawer">
                        <summary className="fw-diagnostics-summary">展开查看技术诊断详情</summary>
                        <div className="fw-diagnostics-grid">
                          <div>
                            <span className="fw-diag-k">执行角色</span>
                            <span className="fw-diag-v">
                              {stepDiagnostics.executorRole ?? '未指定'}
                            </span>
                          </div>
                          <div>
                            <span className="fw-diag-k">派单依据</span>
                            <span className="fw-diag-v">{stepDiagnostics.selectionReason}</span>
                          </div>
                          <div>
                            <span className="fw-diag-k">策略摘要</span>
                            <span className="fw-diag-v">
                              {stepDiagnostics.strategySummary ?? '默认路由'}
                            </span>
                          </div>
                          <div>
                            <span className="fw-diag-k">执行经验检索</span>
                            <span className="fw-diag-v">
                              {stepDiagnostics.ragStatus ?? '未记录'}
                            </span>
                          </div>
                          <div>
                            <span className="fw-diag-k">步骤 / 纪元</span>
                            <span className="fw-diag-v mono">
                              {stepDiagnostics.stepId} · epoch {stepDiagnostics.epoch}
                            </span>
                          </div>
                          <div>
                            <span className="fw-diag-k">产出标识</span>
                            <span className="fw-diag-v mono">
                              {stepDiagnostics.artifactId ?? '无'}
                            </span>
                          </div>
                          {step.blockedCode !== undefined &&
                            step.blockedCode !== null &&
                            step.blockedCode.trim().length > 0 && (
                              <div>
                                <span className="fw-diag-k">阻塞代码</span>
                                <span className="fw-diag-v mono">{step.blockedCode}</span>
                              </div>
                            )}
                        </div>
                      </details>
                    )}

                    {step.verificationNotes !== undefined &&
                      step.verificationNotes !== null &&
                      step.verificationNotes.trim().length > 0 && (
                        <div className="founder-prior-notes">
                          <div className="founder-detail-label">你的上次备注 / 修改意见</div>
                          <div className="founder-prior-notes-text">{step.verificationNotes}</div>
                        </div>
                      )}

                    {/* Per-Step Interactive Review Intervention */}
                    {step.reviewStatus === 'PENDING_REVIEW' && (
                      <div className="founder-review-intervention">
                        <label className="founder-review-field">
                          <span className="founder-review-field-label">介入调整 / 补充说明</span>
                          <textarea
                            className="founder-review-textarea"
                            rows={3}
                            value={stepNotes}
                            disabled={reviewActionDisabled}
                            placeholder="可输入修改意见（如：指定平台与运营主题、去掉占位符、调整语气），或填写你已手动完成的外部操作回执..."
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setReviewNotesByStepId((prev) => ({
                                ...prev,
                                [step.stepId]: nextVal,
                              }));
                            }}
                          />
                        </label>

                        <div className="founder-step-actions">
                          <button
                            type="button"
                            className="btn btn-emerald btn-sm"
                            disabled={reviewActionDisabled}
                            onClick={() => void handleVerifyStep(taskId, step, 'PASS')}
                          >
                            {isStepBusy
                              ? '提交中...'
                              : hasStepNotes
                                ? '附说明验收通过'
                                : '确认验收通过'}
                          </button>

                          {step.canRetry && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={reviewActionDisabled}
                              onClick={() => void handleVerifyStep(taskId, step, 'RETRY')}
                            >
                              按意见调整重做
                            </button>
                          )}

                          {step.retriesExhausted && (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={reviewActionDisabled}
                              onClick={() => void handleVerifyStep(taskId, step, 'FAIL')}
                            >
                              标记失败
                            </button>
                          )}

                          <button
                            type="button"
                            className={`btn btn-sm ${
                              isFocusedForDiscussion ? 'founder-discuss-btn-active' : ''
                            }`}
                            disabled={!canUseDesk}
                            onClick={() => handleStartReviewDiscussion(taskId, taskTitle, step)}
                          >
                            {isFocusedForDiscussion ? '正在对话讨论中' : '在对话中讨论调整'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {supersededSteps.length > 0 && (
              <details className="fw-superseded-details">
                <summary className="fw-diagnostics-summary">
                  历史方案已替换 / 取消步骤（{supersededSteps.length}）
                </summary>
                <div className="fw-superseded-list">
                  {supersededSteps.map((oldStep) => (
                    <div key={oldStep.stepId} className="fw-superseded-item">
                      <span>{oldStep.title}</span>
                      <span className="fw-source-meta">
                        方案 v{oldStep.planVersion} · {oldStep.status}
                      </span>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {/* Task-Level Action Footer */}
            <div className="founder-task-actions">
              {deliverables.status === 'DRAFT' && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={
                    taskActionBusyId !== null || verifyingStepId !== null || companyStopped
                  }
                  onClick={() =>
                    void handleTaskTransition(deliverables.taskId, 'READY', deliverables.version)
                  }
                >
                  {taskActionBusyId === deliverables.taskId ? '启动中...' : '开始执行'}
                </button>
              )}

              {deliverables.canCompleteTask && (
                <button
                  type="button"
                  className="btn btn-emerald btn-sm"
                  disabled={
                    taskActionBusyId !== null || verifyingStepId !== null || companyStopped
                  }
                  onClick={() =>
                    void handleTaskTransition(
                      deliverables.taskId,
                      'COMPLETED',
                      deliverables.version,
                    )
                  }
                >
                  {taskActionBusyId === deliverables.taskId ? '提交中...' : '确认结案'}
                </button>
              )}

              {deliverables.hasFailedSteps &&
                (deliverables.status === 'ACTIVE' || deliverables.status === 'VERIFYING') && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={
                      taskActionBusyId !== null || verifyingStepId !== null || companyStopped
                    }
                    onClick={() =>
                      void handleTaskTransition(deliverables.taskId, 'FAILED', deliverables.version)
                    }
                  >
                    {taskActionBusyId === deliverables.taskId ? '处理中...' : '终止任务'}
                  </button>
                )}

              {canUseDesk && !isTaskThreadActive && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void openTaskThread(taskId)}
                >
                  进入任务会话
                </button>
              )}

              <button
                type="button"
                className="btn btn-sm"
                disabled={loadingDeliverableTaskId === taskId}
                onClick={() => void loadTaskDeliverables(taskId, false)}
              >
                刷新成果
              </button>
            </div>
          </>
        ) : null}
      </div>
    );
  };

  // Off-overview legacy/archived task opened via searchable thread switcher
  const pinnedLegacyTaskId =
    selectedTaskId !== null && !tasksById.has(selectedTaskId) ? selectedTaskId : null;
  const pinnedLegacyDeliverables =
    pinnedLegacyTaskId !== null ? deliverablesByTask[pinnedLegacyTaskId] : undefined;
  const pinnedLegacyThreadItem =
    pinnedLegacyTaskId !== null
      ? taskThreads.find((item) => item.taskId === pinnedLegacyTaskId)
      : undefined;

  return (
    <div className="founder-workspace">
      {/* Left Pane: 需求与任务专属对话台 */}
      <section className="panel founder-desk-pane" aria-label="需求对话台">
        <div className="founder-pane-header">
          <div>
            <h2 className="founder-pane-title">需求与进度对话</h2>
            <div className="founder-pane-subtitle">
              {activeThread?.kind === 'task'
                ? '任务专属会话 · 持续留存上下文与交付素材'
                : '用自然语言描述目标或上传素材，确认方案后再交办执行'}
            </div>
          </div>
          {canUseDesk && (activeThread === null || activeThread.kind === 'inbox') && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleStartNewInboxThread()}
              disabled={sendingChat || archivingInbox}
            >
              {archivingInbox ? '创建中...' : '开启新总台对话'}
            </button>
          )}
        </div>

        {/* Thread Switcher Bar */}
        {canUseDesk && (
          <div className="fw-thread-switcher" ref={threadPickerContainerRef}>
            <div className="fw-thread-tabs" role="tablist" aria-label="会话切换">
              <button
                type="button"
                role="tab"
                aria-selected={activeThread === null || activeThread.kind === 'inbox'}
                className={`fw-thread-tab ${
                  activeThread === null || activeThread.kind === 'inbox'
                    ? 'fw-thread-tab-active'
                    : ''
                }`}
                onClick={() => {
                  setThreadPickerOpen(false);
                  void openInboxThread();
                }}
              >
                <span>总台（新需求）</span>
                {inboxThread !== null && inboxThread.messageCount > 0 && (
                  <span className="fw-thread-count">{inboxThread.messageCount}</span>
                )}
              </button>

              {activeThread?.kind === 'task' && (
                <button
                  type="button"
                  role="tab"
                  aria-selected="true"
                  className="fw-thread-tab fw-thread-tab-active fw-thread-tab-task"
                  title={activeThread.title}
                  onClick={() => {
                    if (activeThread.taskId !== null) {
                      setTaskFilter('all');
                      setSelectedTaskId(activeThread.taskId);
                    }
                  }}
                >
                  <span className="fw-thread-tab-title">{activeThread.title}</span>
                  {activeTaskBadge !== null && (
                    <span className={`pill fw-thread-pill-mini ${activeTaskBadge.pillClass}`}>
                      {activeTaskBadge.label}
                    </span>
                  )}
                </button>
              )}

              <button
                type="button"
                className={`fw-thread-picker-trigger ${
                  threadPickerOpen ? 'fw-thread-picker-trigger-open' : ''
                }`}
                aria-expanded={threadPickerOpen}
                aria-haspopup="listbox"
                onClick={handleToggleThreadPicker}
              >
                <span>全部任务会话 ({totalTaskThreads})</span>
                <span className="fw-caret" aria-hidden="true">
                  {threadPickerOpen ? '▴' : '▾'}
                </span>
              </button>
            </div>

            {threadPickerOpen && (
              <div className="fw-thread-popover" role="dialog" aria-label="搜索全部任务会话">
                <div className="fw-thread-popover-head">
                  <input
                    ref={threadSearchInputRef}
                    type="search"
                    className="fw-thread-search-input"
                    value={threadSearchQuery}
                    placeholder="搜索任意任务名称（含历史已完成任务）..."
                    onChange={(e) => handleThreadSearchChange(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setThreadPickerOpen(false)}
                  >
                    收起
                  </button>
                </div>

                {threadListError !== null && (
                  <div className="banner-warn fw-thread-popover-notice">{threadListError}</div>
                )}

                <div className="fw-thread-popover-list" role="listbox">
                  {loadingThreadList && taskThreads.length === 0 ? (
                    <div className="fw-thread-popover-empty">正在加载任务会话列表...</div>
                  ) : taskThreads.length === 0 ? (
                    <div className="fw-thread-popover-empty">
                      {threadSearchQuery.trim().length > 0
                        ? '未找到匹配的任务会话，可换个关键词试试。'
                        : '暂无任务会话，交办第一个需求后将自动生成专属会话。'}
                    </div>
                  ) : (
                    taskThreads.map((item) => {
                      const isCurrent = activeThread?.taskId === item.taskId;
                      const itemBadge = getTaskStatusBadge(item.status, {
                        needsReview: item.needsReview,
                        businessStatus: item.businessStatus,
                      });
                      return (
                        <button
                          key={item.taskId}
                          type="button"
                          role="option"
                          aria-selected={isCurrent}
                          className={`fw-thread-item ${
                            isCurrent ? 'fw-thread-item-active' : ''
                          }`}
                          onClick={() => handleOpenTaskAndThread(item.taskId, item.threadId)}
                        >
                          <div className="fw-thread-item-top">
                            <span className="fw-thread-item-title">{item.title}</span>
                            <span className={`pill fw-thread-pill-mini ${itemBadge.pillClass}`}>
                              {itemBadge.label}
                            </span>
                          </div>
                          <div className="fw-thread-item-preview">
                            {item.lastMessagePreview !== null &&
                            item.lastMessagePreview.trim().length > 0
                              ? item.lastMessagePreview
                              : '点击进入该任务的专属持久会话'}
                          </div>
                          <div className="fw-thread-item-meta">
                            <span>{item.messageCount} 条消息</span>
                            {item.attachmentCount > 0 && <span>{item.attachmentCount} 个素材</span>}
                            <span>更新于 {formatChineseTime(item.updatedAtIso)}</span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>

                {hasMoreTaskThreads && (
                  <div className="fw-thread-popover-footer">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={loadingMoreThreads}
                      onClick={() =>
                        void loadThreadList(threadSearchQuery, taskThreads.length, true)
                      }
                    >
                      {loadingMoreThreads ? '加载中...' : '加载更多'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {session !== null && !session.canUseFounderDesk && (
          <div className="banner-warn" role="status">
            当前账号为只读查看权限，暂无法通过对话交办新任务。你仍可在右侧查看任务进度与交付成果。
          </div>
        )}

        {companyStopped && (
          <div className="banner-warn" role="status">
            公司当前处于暂停状态，期间仍可查询历史进展，但暂无法交办新任务或审批执行。
          </div>
        )}

        {isCompletedTaskThread && (
          <div className="fw-completed-continuity-banner" role="status">
            该任务已完成，你仍可继续在此追问成果细节、上传新素材，或让我基于这份成果发起新一轮跟进任务。
          </div>
        )}

        {threadLoadError !== null && (
          <div className="banner-warn founder-chat-error" role="alert">
            <span>{threadLoadError}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                if (activeThread !== null) {
                  void openThreadById(activeThread.threadId);
                } else {
                  void openInboxThread();
                }
              }}
            >
              重试加载
            </button>
          </div>
        )}

        <div className="founder-chat-thread" ref={chatScrollRef}>
          {loadingThread && chatTurns.length === 0 ? (
            <div className="empty-state">正在加载历史会话记录...</div>
          ) : chatTurns.length === 0 ? (
            <div className="founder-chat-welcome">
              <div className="founder-welcome-heading">
                {activeThread?.kind === 'task'
                  ? `任务专属会话：${activeThread.title}`
                  : '今天想推进哪件事？'}
              </div>
              <p className="founder-welcome-copy">
                {activeThread?.kind === 'task'
                  ? isCompletedTaskThread
                    ? '你可以就这项已完成任务的交付成果继续追问细节、补充新素材，或让我基于当前结果起草下一轮跟进任务方案。'
                    : '你可以围绕这项任务随时追问进展、补充图片/视频/文档素材，或讨论某一步交付成果的调整方向。'
                  : '你可以直接用业务语言说明想法，也可以拖拽、粘贴或选择图片/音视频/文档素材；我会帮你梳理目标、验收标准和执行步骤，并在你亲自确认后正式交办。'}
              </p>
              <div className="founder-starter-chips">
                {(isCompletedTaskThread ? COMPLETED_TASK_QUICK_STARTERS : QUICK_STARTERS).map(
                  (starter) => (
                    <button
                      key={starter}
                      type="button"
                      className="founder-chip"
                      disabled={!canUseDesk || sendingChat}
                      onClick={() => void handleSendChat(starter)}
                    >
                      {starter}
                    </button>
                  ),
                )}
              </div>
            </div>
          ) : (
            chatTurns.map((turn) => {
              const dispatch = turn.dispatch;
              const liveLinkedTask =
                dispatch?.taskId !== null && dispatch?.taskId !== undefined
                  ? tasksById.get(dispatch.taskId)
                  : undefined;
              const draftError =
                turn.proposalId !== undefined ? draftErrorByProposal[turn.proposalId] : undefined;

              let fillReviewTarget: {
                readonly taskId: string;
                readonly stepId: string;
                readonly stepTitle: string;
              } | null = null;
              if (turn.role === 'assistant' && turn.content.trim().length > 0) {
                if (turn.focusTaskId !== undefined && turn.focusStepId !== undefined) {
                  const focusedTask = tasksById.get(turn.focusTaskId);
                  const focusedStep = focusedTask?.steps.find(
                    (s) => s.stepId === turn.focusStepId,
                  );
                  const cachedDeliverableStep = deliverablesByTask[turn.focusTaskId]?.steps.find(
                    (s) => s.stepId === turn.focusStepId,
                  );
                  if (
                    focusedReview?.stepId === turn.focusStepId ||
                    focusedStep?.status === 'VERIFYING' ||
                    cachedDeliverableStep?.reviewStatus === 'PENDING_REVIEW'
                  ) {
                    fillReviewTarget = {
                      taskId: turn.focusTaskId,
                      stepId: turn.focusStepId,
                      stepTitle:
                        turn.focusStepTitle ??
                        focusedStep?.title ??
                        cachedDeliverableStep?.title ??
                        focusedReview?.stepTitle ??
                        '当前步骤',
                    };
                  }
                }
                if (
                  fillReviewTarget === null &&
                  turn.referencedTasks !== undefined &&
                  turn.referencedTasks.length > 0
                ) {
                  for (const refTask of turn.referencedTasks) {
                    const liveTask = tasksById.get(refTask.taskId);
                    const pendingStep = liveTask?.steps.find((s) => s.status === 'VERIFYING');
                    if (pendingStep !== undefined) {
                      fillReviewTarget = {
                        taskId: refTask.taskId,
                        stepId: pendingStep.stepId,
                        stepTitle: pendingStep.title,
                      };
                      break;
                    }
                  }
                }
                if (
                  fillReviewTarget === null &&
                  focusedReview !== null &&
                  turn.id === lastAssistantTurnId
                ) {
                  fillReviewTarget = {
                    taskId: focusedReview.taskId,
                    stepId: focusedReview.stepId,
                    stepTitle: focusedReview.stepTitle,
                  };
                }
              }

              return (
                <div
                  key={turn.id}
                  className={`founder-bubble ${
                    turn.role === 'user' ? 'founder-bubble-user' : 'founder-bubble-assistant'
                  }`}
                >
                  <div className="founder-bubble-meta">
                    <span>{turn.role === 'user' ? '我' : '业务助理'}</span>
                    <span>{formatChineseTime(turn.createdAtIso)}</span>
                  </div>
                  {turn.role === 'assistant' ? (
                    <div className="founder-bubble-md">
                      <MarkdownView content={turn.content} />
                    </div>
                  ) : (
                    <div className="founder-bubble-text">{turn.content}</div>
                  )}

                  {turn.attachments.length > 0 && (
                    <div className="fw-bubble-attachments">
                      {turn.attachments.map((att) => (
                        <MediaAttachmentCard
                          key={`${turn.id}-att-${att.attachmentId}`}
                          attachment={att}
                          token={token}
                          connectionGenRef={connectionGenRef}
                          onUnauthorized={onUnauthorized}
                          variant="chat"
                        />
                      ))}
                    </div>
                  )}

                  {fillReviewTarget !== null && (
                    <div className="founder-bubble-actions">
                      <button
                        type="button"
                        className="btn btn-sm founder-fill-notes-btn"
                        onClick={() => {
                          if (fillReviewTarget !== null) {
                            handleFillReviewNotesFromTurn(turn, fillReviewTarget);
                          }
                        }}
                      >
                        {filledFeedbackTurnId === turn.id
                          ? '已填入修改意见'
                          : '一键填入修改意见'}
                      </button>
                      <span className="founder-hint-muted">
                        填入「{fillReviewTarget.stepTitle}」的验收意见框
                      </span>
                    </div>
                  )}

                  {turn.degraded && (
                    <div className="founder-degraded-note">
                      当前为基础汇总模式，以上为最新任务状态整理。
                    </div>
                  )}

                  {(turn.mode === 'clarification_answered' ||
                    (turn.clarificationAnsweredId !== undefined &&
                      turn.clarificationAnsweredId !== null)) && (
                    <div className="fw-clarification-answered-pill">
                      ✓ 已记录你的补充说明，原步骤已恢复继续执行
                    </div>
                  )}

                  {turn.mode === 'approval_guidance' && (
                    <div className="fw-guidance-banner">
                      涉及高风险操作不会通过对话自动同意。请前往右侧「待你拍板」核对内容后，点击对应项的「同意执行」。
                    </div>
                  )}

                  {turn.capabilityBlockers !== undefined && turn.capabilityBlockers.length > 0 && (
                    <div className="fw-blocker-card" role="region" aria-label="能力缺口与替代建议">
                      <div className="fw-blocker-head">
                        <span className="pill pill-crimson fw-mini-badge">能力缺口与替代建议</span>
                      </div>
                      <div className="fw-blocker-list">
                        {turn.capabilityBlockers.map((blocker, bIdx) => {
                          const altList = getCapabilityBlockerAlternatives(blocker);
                          return (
                            <div key={`${turn.id}-blk-${bIdx}`} className="fw-blocker-item">
                              <div className="fw-blocker-cap">{blocker.capability}</div>
                              <div className="fw-blocker-row">
                                <span className="founder-detail-label">受阻原因：</span>
                                <span>{blocker.reason}</span>
                              </div>
                              {altList.length > 0 && (
                                <div className="fw-blocker-row">
                                  <span className="founder-detail-label">替代建议：</span>
                                  <span>{altList.join('；')}</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {turn.taskControlSuggestion !== undefined &&
                    turn.taskControlSuggestion !== null && (() => {
                      const suggestion = turn.taskControlSuggestion;
                      const suggestionTaskId =
                        turn.focusTaskId ??
                        (activeThread?.kind === 'task' ? activeThread.taskId : null) ??
                        selectedTaskId;
                      const isConfirmingSuggestedCancel =
                        confirmCancelSuggestionTurnId === turn.id;
                      const suggestionDisabled =
                        suggestionTaskId === null ||
                        taskActionBusyId !== null ||
                        verifyingStepId !== null ||
                        companyStopped ||
                        !canUseDesk;

                      return (
                        <div className="fw-control-suggestion-card">
                          <div className="fw-control-suggestion-copy">
                            <span className="pill pill-sky fw-mini-badge">任务控制建议</span>
                            <span>{suggestion.reason}</span>
                          </div>
                          <div className="fw-control-suggestion-actions">
                            {suggestion.action === 'cancel' ? (
                              isConfirmingSuggestedCancel ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-danger btn-sm"
                                    disabled={suggestionDisabled}
                                    onClick={() => {
                                      if (suggestionTaskId !== null) {
                                        void handleConfirmCancelTask(
                                          suggestionTaskId,
                                          undefined,
                                          suggestion.reason,
                                        );
                                      }
                                    }}
                                  >
                                    {taskActionBusyId === suggestionTaskId
                                      ? '正在取消...'
                                      : '再次确认取消任务'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    onClick={() => setConfirmCancelSuggestionTurnId(null)}
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-danger btn-sm"
                                  disabled={suggestionDisabled}
                                  onClick={() => setConfirmCancelSuggestionTurnId(turn.id)}
                                >
                                  {formatTaskControlActionLabel(suggestion.action)}
                                </button>
                              )
                            ) : (
                              <button
                                type="button"
                                className={`btn btn-sm ${
                                  suggestion.action === 'resume' ? 'btn-emerald' : 'btn-primary'
                                }`}
                                disabled={suggestionDisabled}
                                onClick={() => {
                                  if (suggestionTaskId !== null) {
                                    void handlePauseOrResumeTask(
                                      suggestionTaskId,
                                      suggestion.action === 'resume' ? 'resume' : 'pause',
                                    );
                                  }
                                }}
                              >
                                {taskActionBusyId === suggestionTaskId
                                  ? '处理中...'
                                  : formatTaskControlActionLabel(suggestion.action)}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })()}

                  {turn.planRevision !== undefined &&
                    turn.planRevision !== null && (() => {
                      const rev = turn.planRevision;
                      const applied = appliedReplanByTurnId[turn.id];
                      const replanError = replanErrorByTurnId[turn.id];
                      const isApplying = replanningTurnId === turn.id;
                      const revTaskId = resolveRevisionTargetTaskId(
                        rev,
                        turn.focusTaskId,
                        activeThread?.kind === 'task' ? activeThread.taskId : null,
                        selectedTaskId,
                      );
                      const hasValidBaseVersions = hasValidRevisionBaseVersions(rev);
                      const loadedDeliverable =
                        revTaskId !== null ? deliverablesByTask[revTaskId] : undefined;
                      const loadedTask = revTaskId !== null ? tasksById.get(revTaskId) : undefined;
                      const currentPlanVersion =
                        loadedDeliverable?.planVersion ?? loadedTask?.planVersion;
                      const hasPlanVersionMismatch =
                        hasValidBaseVersions &&
                        currentPlanVersion !== undefined &&
                        rev.basePlanVersion !== currentPlanVersion;
                      const isStaleRevision =
                        applied === undefined &&
                        (!hasValidBaseVersions ||
                          hasPlanVersionMismatch ||
                          staleReplanByTurnId[turn.id] === true);
                      const removedKeys = [
                        ...rev.cancelStepKeys,
                        ...(rev.supersedeStepKeys ?? []),
                      ];

                      return (
                        <div
                          className={`fw-revision-card ${
                            isStaleRevision ? 'fw-revision-card-stale' : ''
                          }`}
                          role="region"
                          aria-label="方案变更确认"
                        >
                          <div className="founder-proposal-header">
                            <div className="fw-proposal-header-left">
                              <span className="founder-proposal-badge">方案变更确认</span>
                              {hasValidBaseVersions && (
                                <span className="pill pill-muted fw-mini-badge">
                                  基于方案 v{rev.basePlanVersion}
                                </span>
                              )}
                              {rev.addedDimensions !== undefined &&
                                rev.addedDimensions.length > 0 &&
                                rev.addedDimensions.map((dim, dIdx) => (
                                  <span
                                    key={`${turn.id}-dim-${dIdx}`}
                                    className="pill pill-sky fw-mini-badge"
                                  >
                                    + {dim}
                                  </span>
                                ))}
                            </div>
                            {applied !== undefined ? (
                              <span className="pill pill-emerald">
                                已升级至方案 v{applied.planVersion}
                              </span>
                            ) : isStaleRevision ? (
                              <span className="pill pill-crimson">版本已过期</span>
                            ) : (
                              <span className="pill pill-amber">待确认变更</span>
                            )}
                          </div>

                          <div className="fw-revision-summary">{rev.summary}</div>

                          {rev.impactSummary.trim().length > 0 && (
                            <div className="fw-revision-impact">
                              <span className="founder-detail-label">影响说明：</span>
                              <span>{rev.impactSummary}</span>
                            </div>
                          )}

                          {rev.willInvalidateApprovals === true && (
                            <div className="fw-revision-warn" role="alert">
                              旧的待审批事项将自动作废，避免参数错配
                            </div>
                          )}

                          {rev.newGoal !== undefined &&
                            rev.newGoal !== null &&
                            rev.newGoal.trim().length > 0 && (
                              <div className="fw-revision-meta-block">
                                <div className="founder-detail-label">更新后目标</div>
                                <div className="founder-detail-text">{rev.newGoal}</div>
                              </div>
                            )}

                          {rev.newAcceptanceCriteria !== undefined &&
                            rev.newAcceptanceCriteria.length === 0 && (
                              <div className="fw-revision-warn" role="alert">
                                验收标准变更：将清空当前任务既有验收标准
                              </div>
                            )}

                          {rev.newAcceptanceCriteria !== undefined &&
                            rev.newAcceptanceCriteria.length > 0 && (
                              <div className="fw-revision-meta-block">
                                <div className="founder-detail-label">更新后验收标准</div>
                                <ul className="founder-criteria-list">
                                  {rev.newAcceptanceCriteria.map((ac, acIdx) => (
                                    <li key={`${turn.id}-rev-ac-${acIdx}`}>{ac}</li>
                                  ))}
                                </ul>
                              </div>
                            )}

                          <div className="fw-revision-diff-grid">
                            {rev.reuseStepKeys.length > 0 && (
                              <div className="fw-revision-diff-group fw-revision-step-reused">
                                <div className="fw-revision-diff-label">
                                  保留复用（{rev.reuseStepKeys.length}）
                                </div>
                                <ul>
                                  {rev.reuseStepKeys.map((key, kIdx) => (
                                    <li key={`${turn.id}-reuse-${kIdx}`}>
                                      {resolveStepDisplayName(revTaskId, key)}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {rev.addSteps.length > 0 && (
                              <div className="fw-revision-diff-group fw-revision-step-added">
                                <div className="fw-revision-diff-label">
                                  新增 / 更新（{rev.addSteps.length}）
                                </div>
                                <ul>
                                  {rev.addSteps.map((step, sIdx) => (
                                    <li key={`${turn.id}-add-${sIdx}`}>
                                      <span>{step.title}</span>
                                      {step.intensity !== undefined && (
                                        <span className="fw-source-meta">
                                          {' '}
                                          · {INTENSITY_LABELS[step.intensity]}
                                        </span>
                                      )}
                                      {step.dimensions !== undefined &&
                                        step.dimensions.length > 0 && (
                                          <span className="fw-source-meta">
                                            {' '}
                                            [{step.dimensions.join(' / ')}]
                                          </span>
                                        )}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {removedKeys.length > 0 && (
                              <div className="fw-revision-diff-group fw-revision-step-cancelled">
                                <div className="fw-revision-diff-label">
                                  取消 / 替换（{removedKeys.length}）
                                </div>
                                <ul>
                                  {removedKeys.map((key, rIdx) => (
                                    <li key={`${turn.id}-cancel-${rIdx}`}>
                                      {resolveStepDisplayName(revTaskId, key)}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>

                          {isStaleRevision && (
                            <div className="fw-revision-stale-box" role="alert">
                              <div className="fw-revision-stale-copy">
                                <span>
                                  该方案变更建议基于旧版本生成，当前计划已更新，请重新生成最新变更预览
                                </span>
                                {hasPlanVersionMismatch ? (
                                  <span className="fw-revision-stale-meta">
                                    （建议基线：方案 v{rev.basePlanVersion} · 当前：方案 v
                                    {currentPlanVersion}）
                                  </span>
                                ) : !hasValidBaseVersions ? (
                                  <span className="fw-revision-stale-meta">
                                    （历史建议卡片缺少基线版本绑定）
                                  </span>
                                ) : null}
                              </div>
                              <div className="fw-revision-stale-actions">
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={!canUseDesk || sendingChat}
                                  onClick={() => handleRequestFreshRevisionPreview(turn, revTaskId)}
                                >
                                  重新生成最新变更预览
                                </button>
                              </div>
                            </div>
                          )}

                          {replanError !== undefined && !isStaleRevision && (
                            <div className="banner-warn">{replanError}</div>
                          )}

                          {applied !== undefined ? (
                            <div className="fw-revision-applied-banner">
                              已升级至方案 v{applied.planVersion} 并继续执行
                              {applied.invalidatedApprovalsCount > 0
                                ? `（已自动作废 ${applied.invalidatedApprovalsCount} 项旧审批）`
                                : ''}
                            </div>
                          ) : (
                            <div className="founder-proposal-actions">
                              <button
                                type="button"
                                className="btn btn-emerald btn-sm"
                                disabled={
                                  replanningTurnId !== null ||
                                  companyStopped ||
                                  !canUseDesk ||
                                  revTaskId === null ||
                                  isStaleRevision
                                }
                                onClick={() => void handleApplyPlanRevision(turn)}
                              >
                                {isApplying
                                  ? '正在更新计划...'
                                  : '确认更新计划并继续执行'}
                              </button>
                              {revTaskId === null && (
                                <span className="founder-hint-muted">
                                  请先在右侧选中对应任务再确认更新
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                  {turn.followUpQuestions !== undefined && turn.followUpQuestions.length > 0 && (
                    <div className="founder-followup-block">
                      <div className="founder-sub-label">可点击快速补充说明：</div>
                      <div className="founder-starter-chips">
                        {turn.followUpQuestions.map((question, idx) => (
                          <button
                            key={`${turn.id}-q-${idx}`}
                            type="button"
                            className="founder-chip founder-chip-followup"
                            disabled={!canUseDesk || sendingChat}
                            onClick={() => handleFollowUpChipClick(question)}
                          >
                            {question}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {turn.referencedTasks !== undefined && turn.referencedTasks.length > 0 && (
                    <div className="founder-ref-tasks">
                      <div className="founder-sub-label">相关任务（点击查看交付并进入会话）：</div>
                      <div className="founder-ref-list">
                        {turn.referencedTasks.map((refTask) => (
                          <button
                            key={refTask.taskId}
                            type="button"
                            className="founder-ref-badge"
                            onClick={() => handleOpenTaskAndThread(refTask.taskId)}
                          >
                            <span className="founder-ref-title">{refTask.title}</span>
                            <span className={`pill ${mapReferencedStatusPill(refTask.status)}`}>
                              {refTask.businessStatus}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {turn.proposalId !== undefined &&
                    (turn.draft !== undefined || dispatch !== undefined) && (() => {
                      const proposalBlockers = turn.capabilityBlockers ?? [];
                      const isProposalBlocked = isProposalTurnBlocked(turn);
                      const isNotYetDispatched = dispatch === undefined || dispatch.phase !== 'DISPATCHED';

                      return (
                        <div
                          className={`founder-proposal-card ${
                            isProposalBlocked && isNotYetDispatched
                              ? 'fw-proposal-card-blocked'
                              : ''
                          }`}
                        >
                          <div className="founder-proposal-header">
                            <div className="fw-proposal-header-left">
                              <span className="founder-proposal-badge">需求确认卡</span>
                              {dispatch === undefined && proposalCandidateAttachmentIds.length > 0 && (
                                <span className="pill pill-sky fw-proposal-attach-pill">
                                  将自动附带 {proposalCandidateAttachmentIds.length} 个已上传素材
                                </span>
                              )}
                              {dispatch !== undefined && dispatch.attachmentIds.length > 0 && (
                                <span className="pill pill-muted fw-proposal-attach-pill">
                                  已附带 {dispatch.attachmentIds.length} 个素材
                                </span>
                              )}
                            </div>

                            {dispatch !== undefined && dispatch.phase === 'DISPATCHED' && (
                              <span
                                className={`pill ${
                                  liveLinkedTask !== undefined
                                    ? getTaskBusinessBadge(liveLinkedTask).pillClass
                                    : getDispatchedCardBadge(dispatch.taskStatus).pillClass
                                }`}
                              >
                                {liveLinkedTask !== undefined
                                  ? liveLinkedTask.status === 'READY'
                                    ? '已派发，等待 AI 接单'
                                    : getTaskBusinessBadge(liveLinkedTask).label
                                  : getDispatchedCardBadge(dispatch.taskStatus).label}
                              </span>
                            )}
                            {dispatch === undefined && isProposalBlocked && (
                              <span className="pill pill-crimson">能力受阻 · 暂不可派发</span>
                            )}
                            {dispatch !== undefined &&
                              dispatch.phase !== 'DISPATCHED' &&
                              (isProposalBlocked ? (
                                <span className="pill pill-crimson">能力受阻 · 暂不可派发</span>
                              ) : confirmingProposalId === turn.proposalId ? (
                                <span className="pill pill-sky">正在交办...</span>
                              ) : (
                                <span className="pill pill-amber">派发待继续</span>
                              ))}
                          </div>

                          {dispatch !== undefined ? (
                            <div className="founder-proposal-locked">
                              <div className="founder-locked-row">
                                <span className="founder-locked-label">任务名称</span>
                                <strong>{dispatch.publicProposal.title}</strong>
                              </div>
                              <div className="founder-locked-row">
                                <span className="founder-locked-label">核心目标</span>
                                <div>{dispatch.publicProposal.goal}</div>
                              </div>
                              <div className="founder-locked-row">
                                <span className="founder-locked-label">执行强度</span>
                                <span>{INTENSITY_LABELS[dispatch.publicProposal.intensity]}</span>
                              </div>
                              {dispatch.publicProposal.acceptanceCriteria.length > 0 && (
                                <div className="founder-locked-row">
                                  <span className="founder-locked-label">验收标准</span>
                                  <ul className="founder-criteria-list">
                                    {dispatch.publicProposal.acceptanceCriteria.map((item, idx) => (
                                      <li key={`${dispatch.proposalId}-ac-${idx}`}>{item}</li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                              <div className="founder-locked-row">
                                <span className="founder-locked-label">执行步骤</span>
                                <ol className="founder-step-preview-list">
                                  {dispatch.publicProposal.steps.map((step, idx) => (
                                    <li key={`${dispatch.proposalId}-step-${idx}`}>{step.title}</li>
                                  ))}
                                </ol>
                              </div>

                              {isProposalBlocked && dispatch.phase !== 'DISPATCHED' && (
                                <div className="fw-proposal-blocker-notice" role="alert">
                                  <div className="fw-proposal-blocker-head">
                                    <span className="pill pill-crimson fw-mini-badge">
                                      禁止直接派发
                                    </span>
                                    <span>
                                      该方案依赖的工具、角色或能力当前不可用，请按替代建议生成可执行方案后再确认派发。
                                    </span>
                                  </div>
                                  {proposalBlockers.length > 0 && (
                                    <ul className="fw-proposal-blocker-list">
                                      {proposalBlockers.map((blk, bIdx) => {
                                        const altList = getCapabilityBlockerAlternatives(blk);
                                        return (
                                          <li key={`${turn.id}-prop-blk-locked-${bIdx}`}>
                                            <strong>{blk.capability}</strong>：{blk.reason}
                                            {altList.length > 0
                                              ? `（替代建议：${altList.join('；')}）`
                                              : ''}
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  )}
                                  <div className="fw-proposal-blocker-actions">
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      disabled={!canUseDesk || sendingChat}
                                      onClick={() => handleRequestAlternativeProposal(turn)}
                                    >
                                      按替代建议生成可执行方案
                                    </button>
                                  </div>
                                </div>
                              )}

                              {dispatch.phase !== 'DISPATCHED' && !isProposalBlocked && (
                                <div className="banner-warn">
                                  {draftError?.message ??
                                    dispatch.lastPublicError ??
                                    '上次派发尚未完成，可点击下方按钮安全重试，不会重复创建任务。'}
                                </div>
                              )}

                              <div className="founder-proposal-actions">
                                {dispatch.phase === 'DISPATCHED' && dispatch.taskId !== null && (
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    onClick={() => {
                                      if (dispatch.taskId !== null) {
                                        handleOpenTaskAndThread(
                                          dispatch.taskId,
                                          dispatch.taskThreadId,
                                        );
                                      }
                                    }}
                                  >
                                    查看任务并进入会话
                                  </button>
                                )}
                                {dispatch.phase !== 'DISPATCHED' && (
                                  <button
                                    type="button"
                                    className="btn btn-primary"
                                    disabled={
                                      confirmingProposalId !== null ||
                                      companyStopped ||
                                      !canUseDesk ||
                                      isProposalBlocked
                                    }
                                    onClick={() => void handleRetryServerDispatch(turn)}
                                  >
                                    {confirmingProposalId === turn.proposalId
                                      ? '正在重试派发...'
                                      : '重试派发'}
                                  </button>
                                )}
                              </div>
                            </div>
                          ) : turn.draft !== undefined ? (
                            <div className="founder-proposal-editor">
                              <label className="founder-form-field">
                                <span>任务名称</span>
                                <input
                                  type="text"
                                  value={turn.draft.title}
                                  disabled={confirmingProposalId !== null || !canUseDesk}
                                  onChange={(e) =>
                                    updateProposalDraft(turn.id, (curr) => ({
                                      ...curr,
                                      title: e.target.value,
                                    }))
                                  }
                                />
                              </label>

                              <label className="founder-form-field">
                                <span>核心目标</span>
                                <textarea
                                  rows={2}
                                  value={turn.draft.goal}
                                  disabled={confirmingProposalId !== null || !canUseDesk}
                                  onChange={(e) =>
                                    updateProposalDraft(turn.id, (curr) => ({
                                      ...curr,
                                      goal: e.target.value,
                                    }))
                                  }
                                />
                              </label>

                              <label className="founder-form-field">
                                <span>验收标准（每行一条）</span>
                                <textarea
                                  rows={3}
                                  value={turn.draft.acceptanceCriteriaText}
                                  disabled={confirmingProposalId !== null || !canUseDesk}
                                  onChange={(e) =>
                                    updateProposalDraft(turn.id, (curr) => ({
                                      ...curr,
                                      acceptanceCriteriaText: e.target.value,
                                    }))
                                  }
                                />
                              </label>

                              <label className="founder-form-field founder-form-field-compact">
                                <span>执行强度</span>
                                <select
                                  value={turn.draft.intensity}
                                  disabled={confirmingProposalId !== null || !canUseDesk}
                                  onChange={(e) => {
                                    const nextIntensity = e.target.value as ProposalIntensity;
                                    updateProposalDraft(turn.id, (curr) => ({
                                      ...curr,
                                      intensity: nextIntensity,
                                      steps: curr.steps.map((step) =>
                                        step.intensity === undefined ||
                                        step.intensity === curr.intensity
                                          ? { ...step, intensity: nextIntensity }
                                          : step,
                                      ),
                                    }));
                                  }}
                                >
                                  <option value="light">轻量快速</option>
                                  <option value="standard">标准均衡</option>
                                  <option value="deep">深度分析</option>
                                </select>
                              </label>

                              <div className="founder-form-field">
                                <div className="founder-steps-header">
                                  <span>执行步骤</span>
                                  {turn.draft.steps.length < 5 && (
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      disabled={confirmingProposalId !== null || !canUseDesk}
                                      onClick={() =>
                                        updateProposalDraft(turn.id, (curr) => ({
                                          ...curr,
                                          steps: [
                                            ...curr.steps,
                                            {
                                              title: '',
                                              intensity: curr.intensity,
                                              dependsOnStepIndexes:
                                                curr.steps.length > 0 ? [curr.steps.length - 1] : [],
                                            },
                                          ],
                                        }))
                                      }
                                    >
                                      + 添加步骤
                                    </button>
                                  )}
                                </div>

                                <div className="founder-step-inputs">
                                  {turn.draft.steps.map((step, stepIndex) => (
                                    <div
                                      key={`${turn.id}-edit-step-${stepIndex}`}
                                      className="founder-step-input-row"
                                    >
                                      <span className="founder-step-num">{stepIndex + 1}</span>
                                      <input
                                        type="text"
                                        placeholder={`步骤 ${stepIndex + 1} 内容`}
                                        value={step.title}
                                        disabled={confirmingProposalId !== null || !canUseDesk}
                                        onChange={(e) =>
                                          updateProposalDraft(turn.id, (curr) => ({
                                            ...curr,
                                            steps: curr.steps.map((s, i) =>
                                              i === stepIndex ? { ...s, title: e.target.value } : s,
                                            ),
                                          }))
                                        }
                                      />
                                      {turn.draft !== undefined && turn.draft.steps.length > 1 && (
                                        <button
                                          type="button"
                                          className="btn btn-sm"
                                          disabled={confirmingProposalId !== null || !canUseDesk}
                                          onClick={() =>
                                            updateProposalDraft(turn.id, (curr) => {
                                              const remaining = curr.steps
                                                .filter((_, i) => i !== stepIndex)
                                                .map((s) => ({
                                                  ...s,
                                                  dependsOnStepIndexes: s.dependsOnStepIndexes
                                                    .filter((dep) => dep !== stepIndex)
                                                    .map((dep) =>
                                                      dep > stepIndex ? dep - 1 : dep,
                                                    ),
                                                }));
                                              return {
                                                ...curr,
                                                steps: remaining,
                                              };
                                            })
                                          }
                                        >
                                          删除
                                        </button>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </div>

                              {isProposalBlocked && (
                                <div className="fw-proposal-blocker-notice" role="alert">
                                  <div className="fw-proposal-blocker-head">
                                    <span className="pill pill-crimson fw-mini-badge">
                                      禁止直接派发
                                    </span>
                                    <span>
                                      当前方案存在服务端拦截的能力/工具/角色缺口，在生成可执行替代方案前无法派发执行。
                                    </span>
                                  </div>
                                  {proposalBlockers.length > 0 && (
                                    <ul className="fw-proposal-blocker-list">
                                      {proposalBlockers.map((blk, bIdx) => {
                                        const altList = getCapabilityBlockerAlternatives(blk);
                                        return (
                                          <li key={`${turn.id}-prop-blk-${bIdx}`}>
                                            <strong>{blk.capability}</strong>：{blk.reason}
                                            {altList.length > 0
                                              ? `（替代建议：${altList.join('；')}）`
                                              : ''}
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  )}
                                  <div className="fw-proposal-blocker-actions">
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      disabled={!canUseDesk || sendingChat}
                                      onClick={() => handleRequestAlternativeProposal(turn)}
                                    >
                                      按替代建议生成可执行方案
                                    </button>
                                  </div>
                                </div>
                              )}

                              {draftError !== undefined && (
                                <div className="banner-warn fw-proposal-error-banner">
                                  <span>{draftError.message}</span>
                                  {draftError.retryable && !isProposalBlocked && (
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      disabled={
                                        confirmingProposalId !== null ||
                                        companyStopped ||
                                        !canUseDesk
                                      }
                                      onClick={() => void handleConfirmProposal(turn)}
                                    >
                                      重试派发
                                    </button>
                                  )}
                                </div>
                              )}

                              <div className="founder-proposal-actions">
                                <button
                                  type="button"
                                  className="btn btn-emerald"
                                  disabled={
                                    confirmingProposalId !== null ||
                                    companyStopped ||
                                    !canUseDesk ||
                                    isProposalBlocked
                                  }
                                  onClick={() => void handleConfirmProposal(turn)}
                                >
                                  {confirmingProposalId === turn.proposalId
                                    ? '正在绑定并派发...'
                                    : '确认并派发执行'}
                                </button>
                                {isProposalBlocked && (
                                  <span className="founder-hint-muted">
                                    请先生成可执行替代方案再派发
                                  </span>
                                )}
                                {!isProposalBlocked && companyStopped && (
                                  <span className="founder-hint-muted">
                                    公司暂停期间暂不可交办新任务
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      );
                    })()}
                </div>
              );
            })
          )}

          {sendingChat && (
            <div className="founder-bubble founder-bubble-assistant founder-bubble-typing">
              <div className="founder-bubble-meta">
                <span>业务助理</span>
              </div>
              <div className="founder-bubble-text">正在整理思路与最新任务信息...</div>
            </div>
          )}
        </div>

        {chatError !== null && (
          <div className="banner-warn founder-chat-error" role="alert">
            <span>{chatError}</span>
            <button type="button" className="btn btn-sm" onClick={() => setChatError(null)}>
              知道了
            </button>
          </div>
        )}

        {focusedReview !== null && (
          <div className="founder-focus-banner" role="status">
            <span className="founder-focus-banner-text">
              正在讨论调整：《{focusedReview.taskTitle}》· {focusedReview.stepTitle}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setFocusedReview(null)}
            >
              退出讨论
            </button>
          </div>
        )}

        {activeThreadOpenClarifications.length > 0 && (() => {
          const primaryClar = activeThreadOpenClarifications[0];
          if (primaryClar === undefined) {
            return null;
          }
          return (
            <div className="fw-composer-clarification-strip" role="status">
              <div className="fw-composer-clarification-top">
                <div className="fw-composer-clarification-title">
                  <span className="pill pill-amber fw-mini-badge">
                    等待你补充（{activeThreadOpenClarifications.length}）
                  </span>
                  <strong>{primaryClar.stepTitle}：</strong>
                  <span>{primaryClar.question}</span>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() =>
                    handleFocusClarificationCard(primaryClar.taskId, primaryClar.clarificationId)
                  }
                >
                  去右侧卡片回复
                </button>
              </div>
              {primaryClar.options.length > 0 && (
                <div className="fw-composer-clarification-chips">
                  {primaryClar.options.slice(0, 4).map((opt, idx) => (
                    <button
                      key={`strip-opt-${primaryClar.clarificationId}-${idx}`}
                      type="button"
                      className="founder-chip founder-chip-followup"
                      disabled={!canUseDesk || sendingChat}
                      onClick={() => {
                        setComposerText(opt);
                        composerInputRef.current?.focus();
                      }}
                    >
                      {opt}
                    </button>
                  ))}
                  <span className="founder-hint-muted">
                    也可直接在此输入框回答，系统会自动唤醒原步骤继续执行
                  </span>
                </div>
              )}
            </div>
          );
        })()}

        <form
          className={`founder-composer ${isDragOver ? 'fw-composer-dragover' : ''}`}
          onDragEnter={handleComposerDragEnter}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
          onSubmit={(e) => {
            e.preventDefault();
            void handleSendChat(composerText);
          }}
        >
          {isDragOver && (
            <div className="fw-drop-overlay" aria-hidden="true">
              <span>松开鼠标即可上传素材文件（支持图片、视频、音频及文档）</span>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={COMPOSER_ACCEPT_ATTR}
            className="fw-hidden-file-input"
            onChange={handleFileInputChange}
          />

          {pendingUploads.length > 0 && (
            <div className="fw-upload-chips" aria-label="待发送素材列表">
              {pendingUploads.map((item) => (
                <div
                  key={item.localId}
                  className={`fw-upload-chip fw-upload-chip-${item.status}`}
                >
                  {item.previewUrl !== null ? (
                    <img
                      src={item.previewUrl}
                      alt={item.filename}
                      className="fw-upload-thumb"
                    />
                  ) : (
                    <span className="fw-upload-icon" aria-hidden="true">
                      {item.mimeType.startsWith('video/')
                        ? '🎬'
                        : item.mimeType.startsWith('audio/')
                          ? '🎵'
                          : '📄'}
                    </span>
                  )}

                  <div className="fw-upload-chip-body">
                    <div className="fw-upload-chip-top">
                      <span className="fw-upload-chip-name" title={item.filename}>
                        {item.filename}
                      </span>
                      <span className="fw-upload-chip-size">
                        {formatFileSize(item.byteLength)}
                      </span>
                    </div>

                    {item.status === 'uploading' && (
                      <div className="fw-upload-progress-wrap">
                        <div className="fw-upload-progress-track">
                          <div
                            className="fw-upload-progress-fill"
                            style={{ width: `${item.progress}%` }}
                          />
                        </div>
                        <span className="fw-upload-progress-pct">{item.progress}%</span>
                      </div>
                    )}

                    {item.status === 'ready' && (
                      <div className="fw-upload-status-ok">已上传，可随消息发送</div>
                    )}

                    {item.status === 'error' && (
                      <div className="fw-upload-status-err">
                        <span>{item.errorMessage ?? '上传失败'}</span>
                        <button
                          type="button"
                          className="fw-upload-retry-btn"
                          onClick={() => handleRetryPendingUpload(item.localId)}
                        >
                          重试
                        </button>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className="fw-upload-remove-btn"
                    aria-label={`移除 ${item.filename}`}
                    title="移除"
                    onClick={() => handleRemovePendingUpload(item.localId)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={composerInputRef}
            className="founder-composer-input"
            rows={2}
            placeholder={
              !canUseDesk
                ? '当前账号暂不支持发起对话交办'
                : focusedReview !== null
                  ? `就「${focusedReview.stepTitle}」说出你希望如何修改或补充，我将帮你梳理具体调整意见...（Enter 发送）`
                  : isCompletedTaskThread
                    ? '可继续追问成果细节、粘贴/拖入新素材，或发起新一轮跟进任务...（Enter 发送）'
                    : '输入你想交办的业务目标，或拖入/粘贴图片、视频、文档素材...（Enter 发送，Shift+Enter 换行）'
            }
            value={composerText}
            disabled={!canUseDesk || sendingChat}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            onPaste={handleComposerPaste}
          />
          <div className="founder-composer-bar">
            <div className="fw-composer-left-tools">
              <button
                type="button"
                className="btn btn-sm fw-attach-btn"
                disabled={!canUseDesk || sendingChat}
                onClick={() => fileInputRef.current?.click()}
              >
                + 添加素材
              </button>
              <label className="founder-intensity-picker">
                <span>默认强度</span>
                <select
                  value={preferredIntensity}
                  disabled={!canUseDesk || sendingChat}
                  onChange={(e) => setPreferredIntensity(e.target.value as ProposalIntensity)}
                >
                  <option value="light">轻量快速</option>
                  <option value="standard">标准均衡</option>
                  <option value="deep">深度分析</option>
                </select>
              </label>
            </div>
            <button type="submit" className="btn btn-primary" disabled={!canSendMessage}>
              {hasUploadingAttachments ? '上传中...' : sendingChat ? '发送中...' : '发送'}
            </button>
          </div>
        </form>
      </section>

      {/* Right Pane: 我的任务与交付成果 */}
      <section className="founder-tasks-pane" aria-label="我的任务与交付成果">
        {/* 3 KPI Summary Cards */}
        <div className="founder-kpi-grid">
          <button
            type="button"
            className={`founder-kpi-card ${taskFilter === 'review' ? 'founder-kpi-active' : ''}`}
            onClick={() => setTaskFilter((prev) => (prev === 'review' ? 'all' : 'review'))}
          >
            <span className="founder-kpi-label">待你验收</span>
            <span
              className={`founder-kpi-value ${kpiCounts.pendingReview > 0 ? 'founder-kpi-amber' : ''}`}
            >
              {kpiCounts.pendingReview}
            </span>
          </button>

          <button
            type="button"
            className={`founder-kpi-card ${taskFilter === 'active' ? 'founder-kpi-active' : ''}`}
            onClick={() => setTaskFilter((prev) => (prev === 'active' ? 'all' : 'active'))}
          >
            <span className="founder-kpi-label">处理中</span>
            <span className="founder-kpi-value founder-kpi-sky">{kpiCounts.inProgress}</span>
          </button>

          <button
            type="button"
            className={`founder-kpi-card ${taskFilter === 'completed' ? 'founder-kpi-active' : ''}`}
            onClick={() => setTaskFilter((prev) => (prev === 'completed' ? 'all' : 'completed'))}
          >
            <span className="founder-kpi-label">已完成</span>
            <span className="founder-kpi-value founder-kpi-emerald">{kpiCounts.completed}</span>
          </button>
        </div>

        {/* Conditional High-Risk Approvals Block (待你拍板) */}
        {approvals.length > 0 && (
          <div className="panel founder-approvals-panel">
            <div className="founder-pane-header">
              <h2 className="founder-pane-title">待你拍板</h2>
              <span className="pill pill-amber">{approvals.length} 项待确认</span>
            </div>

            {approvalFeedback !== null && (
              <div
                className={approvalFeedback.tone === 'info' ? 'banner-info' : 'banner-warn'}
                style={{ marginBottom: '10px' }}
              >
                {approvalFeedback.text}
              </div>
            )}

            <div className="founder-approval-list">
              {approvals.map((item) => {
                const preview = item.businessPreview ?? null;
                const previewKindBadge =
                  preview !== null ? formatApprovalPreviewKind(preview.kind) : null;
                const isIncompletePreview = preview?.incomplete === true;
                const missingTerms = preview?.missingTerms ?? [];

                return (
                  <div
                    key={item.approvalId}
                    className={`founder-approval-item ${
                      isIncompletePreview ? 'fw-approval-item-incomplete' : ''
                    }`}
                  >
                    <div className="founder-approval-copy">
                      {preview !== null ? (
                        <div className="fw-approval-preview">
                          <div className="fw-approval-preview-head">
                            {previewKindBadge !== null && (
                              <span className={`pill fw-mini-badge ${previewKindBadge.pillClass}`}>
                                {previewKindBadge.label}
                              </span>
                            )}
                            {isIncompletePreview && (
                              <span className="pill pill-crimson fw-mini-badge">
                                关键条款缺失
                              </span>
                            )}
                            <strong className="founder-approval-summary">{preview.title}</strong>
                          </div>
                          {preview.summary.trim().length > 0 && (
                            <div className="fw-approval-preview-summary">{preview.summary}</div>
                          )}
                          {preview.fields.length > 0 && (
                            <div className="fw-approval-preview-fields">
                              {preview.fields.map((field, fIdx) => (
                                <div
                                  key={`${item.approvalId}-pf-${fIdx}`}
                                  className={`fw-approval-preview-field ${
                                    field.multiline ? 'fw-approval-preview-field-multiline' : ''
                                  }`}
                                >
                                  <span className="fw-approval-field-label">{field.label}</span>
                                  {field.multiline ? (
                                    <pre className="fw-approval-preview-pre">{field.value}</pre>
                                  ) : (
                                    <span className="fw-approval-field-value">{field.value}</span>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                          {isIncompletePreview && (
                            <div className="fw-approval-incomplete-warn" role="alert">
                              <div className="fw-approval-incomplete-text">
                                {preview.kind === 'payment'
                                  ? '该付款审批缺少可核验的关键条款（金额/币种/收款方），禁止从此卡片一键批准，请先核实或退回重提。'
                                  : '该审批缺少可核验的关键条款，禁止从此卡片一键批准，请先核实或退回重提。'}
                              </div>
                              {missingTerms.length > 0 && (
                                <div className="fw-approval-missing-terms">
                                  <span className="fw-approval-field-label">缺失条款：</span>
                                  <span>{missingTerms.join('、')}</span>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="founder-approval-summary">
                          {item.businessSummary !== undefined &&
                          item.businessSummary.trim().length > 0
                            ? item.businessSummary
                            : '待确认的高风险操作'}
                        </div>
                      )}
                      <div className="founder-approval-meta">
                        有效期至 {formatChineseTime(item.expiresAt)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-emerald btn-sm"
                      disabled={approvingId !== null || companyStopped || isIncompletePreview}
                      title={
                        isIncompletePreview
                          ? '该审批缺少可核验的关键条款，禁止从此卡片一键批准'
                          : undefined
                      }
                      onClick={() => void handleApproveDecision(item)}
                    >
                      {approvingId === item.approvalId ? '提交中...' : '同意执行'}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Business Task List & Deliverable Reader */}
        <div className="panel founder-task-list-panel">
          <div className="founder-pane-header">
            <div>
              <h2 className="founder-pane-title">我的任务与交付成果</h2>
              <div className="founder-pane-subtitle">
                点击任务展开查看交付正文、成品预览并同步打开专属会话
              </div>
            </div>
            {taskFilter !== 'all' && (
              <button type="button" className="btn btn-sm" onClick={() => setTaskFilter('all')}>
                显示全部 ({tasks.length})
              </button>
            )}
          </div>

          {pinnedLegacyTaskId !== null && (
            <div className="fw-pinned-legacy-wrap">
              <div className="founder-detail-label">当前打开的历史任务</div>
              <article className="founder-task-card founder-task-card-expanded">
                <button
                  type="button"
                  className="founder-task-card-trigger"
                  aria-expanded="true"
                  onClick={() => setSelectedTaskId(null)}
                >
                  <div className="founder-task-card-top">
                    <span className="founder-task-title">
                      {pinnedLegacyDeliverables?.title ??
                        pinnedLegacyThreadItem?.title ??
                        activeThread?.title ??
                        '历史任务'}
                    </span>
                    <div className="fw-task-badges">
                      {pinnedLegacyDeliverables?.planVersion !== undefined && (
                        <span className="pill pill-muted fw-mini-badge">
                          方案 v{pinnedLegacyDeliverables.planVersion}
                        </span>
                      )}
                      {pinnedLegacyDeliverables?.paused === true && (
                        <span className="pill pill-amber fw-mini-badge">已暂停</span>
                      )}
                      {(pinnedLegacyDeliverables?.openClarifications?.length ?? 0) > 0 && (
                        <span className="pill pill-amber fw-mini-badge">等待你补充</span>
                      )}
                      {(pinnedLegacyDeliverables?.blockedReason ?? '').trim().length > 0 && (
                        <span className="pill pill-crimson fw-mini-badge">已阻塞</span>
                      )}
                      <span
                        className={`pill ${
                          getTaskStatusBadge(
                            pinnedLegacyDeliverables?.status ??
                              pinnedLegacyThreadItem?.status ??
                              activeThreadTaskStatus,
                            {
                              businessStatus:
                                pinnedLegacyDeliverables?.businessStatus ??
                                pinnedLegacyThreadItem?.businessStatus ??
                                activeThreadTaskBusinessStatus,
                            },
                          ).pillClass
                        }`}
                      >
                        {
                          getTaskStatusBadge(
                            pinnedLegacyDeliverables?.status ??
                              pinnedLegacyThreadItem?.status ??
                              activeThreadTaskStatus,
                            {
                              businessStatus:
                                pinnedLegacyDeliverables?.businessStatus ??
                                pinnedLegacyThreadItem?.businessStatus ??
                                activeThreadTaskBusinessStatus,
                            },
                          ).label
                        }
                      </span>
                    </div>
                  </div>
                  <div className="founder-task-meta">
                    <span>
                      {pinnedLegacyDeliverables !== undefined
                        ? `进度：${
                            pinnedLegacyDeliverables.steps.filter((s) => s.status === 'SUCCEEDED')
                              .length
                          }/${pinnedLegacyDeliverables.steps.length} 步完成`
                        : '正在读取历史任务详情'}
                    </span>
                    <span>点击收起</span>
                  </div>
                </button>
                {renderTaskDetailSection(
                  pinnedLegacyTaskId,
                  pinnedLegacyDeliverables?.title ??
                    pinnedLegacyThreadItem?.title ??
                    activeThread?.title ??
                    '历史任务',
                  pinnedLegacyDeliverables,
                  loadingDeliverableTaskId === pinnedLegacyTaskId &&
                    pinnedLegacyDeliverables === undefined,
                  deliverableErrorByTask[pinnedLegacyTaskId],
                  taskNoticeByTask[pinnedLegacyTaskId],
                )}
              </article>
            </div>
          )}

          {filteredTasks.length === 0 ? (
            <div className="empty-state">
              {tasks.length === 0
                ? '还没有交办任何任务，可以在左侧对话台直接说明你的第一个需求。'
                : '当前筛选条件下暂无任务。'}
            </div>
          ) : (
            <div className="founder-task-cards">
              {filteredTasks.map((task) => {
                const isExpanded = selectedTaskId === task.taskId;
                const isThreadSynced =
                  activeThread?.kind === 'task' && activeThread.taskId === task.taskId;
                const badge = getTaskBusinessBadge(task);
                const activePlanSteps = task.steps.filter((s) => s.inActivePlan !== false);
                const completedSteps = activePlanSteps.filter((s) => s.status === 'SUCCEEDED').length;
                const deliverables = deliverablesByTask[task.taskId];
                const isLoadingDeliverables =
                  loadingDeliverableTaskId === task.taskId && deliverables === undefined;
                const deliverableError = deliverableErrorByTask[task.taskId];
                const taskNotice = taskNoticeByTask[task.taskId];
                const planVersion = deliverables?.planVersion ?? task.planVersion;
                const isPaused = deliverables?.paused ?? task.paused ?? false;
                const hasOpenClarifications =
                  (deliverables?.openClarifications?.length ?? 0) > 0;
                const isBlocked =
                  (deliverables?.blockedReason ?? task.blockedReason ?? '').trim().length > 0;

                return (
                  <article
                    key={task.taskId}
                    className={`founder-task-card ${
                      isExpanded ? 'founder-task-card-expanded' : ''
                    } ${isThreadSynced ? 'fw-task-card-thread-synced' : ''}`}
                  >
                    <button
                      type="button"
                      className="founder-task-card-trigger"
                      aria-expanded={isExpanded}
                      onClick={() => handleToggleTaskCard(task.taskId)}
                    >
                      <div className="founder-task-card-top">
                        <span className="founder-task-title">{task.title}</span>
                        <div className="fw-task-badges">
                          {planVersion !== undefined && (
                            <span className="pill pill-muted fw-mini-badge">
                              方案 v{planVersion}
                            </span>
                          )}
                          {isPaused && (
                            <span className="pill pill-amber fw-mini-badge">已暂停</span>
                          )}
                          {hasOpenClarifications && (
                            <span className="pill pill-amber fw-mini-badge">等待你补充</span>
                          )}
                          {isBlocked && (
                            <span className="pill pill-crimson fw-mini-badge">已阻塞</span>
                          )}
                          <span className={`pill ${badge.pillClass}`}>{badge.label}</span>
                        </div>
                      </div>
                      <div className="founder-task-meta">
                        <span>
                          进度：{completedSteps}/{activePlanSteps.length} 步完成
                          {isThreadSynced ? ' · 当前会话中' : ''}
                        </span>
                        <span>更新于 {formatChineseTime(task.updatedAt)}</span>
                      </div>
                    </button>

                    {isExpanded &&
                      renderTaskDetailSection(
                        task.taskId,
                        task.title,
                        deliverables,
                        isLoadingDeliverables,
                        deliverableError,
                        taskNotice,
                      )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
