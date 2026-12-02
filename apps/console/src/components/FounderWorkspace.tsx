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
  approvePendingActionByReviewRef,
  createOrOpenFounderThreadApi,
  dispatchProposalInThreadApi,
  fetchTaskDeliverablesUser,
  fetchThreadMessagesApi,
  formatUserFacingError,
  issueMediaStreamTicketApi,
  listFounderThreadsApi,
  newIdempotencyKey,
  sendFounderDeskChatApi,
  transitionTaskApi,
  uploadFounderAttachmentApi,
  verifyStepApi,
  type FounderDeskChatMessageDto,
  type FounderDeskReferencedTaskDto,
  type FounderTaskThreadItemDto,
  type FounderThreadMessageDto,
  type FounderThreadSummaryDto,
  type MediaAttachmentPublicDto,
  type MediaStreamTicketDto,
  type PendingApprovalDto,
  type ProposalIntensity,
  type PublicDispatchSnapshotDto,
  type PublicProposalDto,
  type SessionIdentityDto,
  type StepReviewStatus,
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
  readonly mode?: 'clarify' | 'proposal' | 'status_answer';
  readonly followUpQuestions?: readonly string[];
  readonly proposalId?: string;
  readonly draft?: EditableProposalDraft;
  readonly dispatch?: PublicDispatchSnapshotDto;
  readonly referencedTasks?: readonly FounderDeskReferencedTaskDto[];
  readonly degraded?: boolean;
  readonly focusTaskId?: string;
  readonly focusStepId?: string;
  readonly focusStepTitle?: string;
  readonly attachments: readonly MediaAttachmentPublicDto[];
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

function mapThreadMessageToTurn(msg: FounderThreadMessageDto): ChatTurnItem {
  const draft = msg.proposal !== undefined ? buildDraftFromProposal(msg.proposal) : undefined;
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
  return `${task.taskId}|${task.status}|${task.version}|${task.updatedAt}|${stepsPart}`;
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
  const actionAbortRef = useRef<AbortController | null>(null);
  const uploadAbortMapRef = useRef<Map<string, AbortController>>(new Map());

  // DOM refs
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const threadPickerContainerRef = useRef<HTMLDivElement | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement | null>(null);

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
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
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

  // Automatically fetch/refresh deliverables whenever the selected task changes or updates via polling.
  useEffect(() => {
    if (selectedTaskId === null) {
      return;
    }
    const hasCached = deliverablesByTask[selectedTaskId] !== undefined;
    void loadTaskDeliverables(selectedTaskId, hasCached);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTaskId, selectedTaskFingerprint]);

  const activeLiveTask = useMemo(() => {
    if (activeThread?.kind !== 'task' || activeThread.taskId === null) {
      return undefined;
    }
    return tasksById.get(activeThread.taskId);
  }, [activeThread, tasksById]);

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
    async (rawText: string): Promise<void> => {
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
        activeFocus === null && targetThread?.kind === 'task' && targetThread.taskId !== null
          ? targetThread.taskId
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
      loadThreadList,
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

                  {turn.proposalId !== undefined && (turn.draft !== undefined || dispatch !== undefined) && (
                    <div className="founder-proposal-card">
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
                        {dispatch !== undefined &&
                          dispatch.phase !== 'DISPATCHED' &&
                          (confirmingProposalId === turn.proposalId ? (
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

                          {dispatch.phase !== 'DISPATCHED' && (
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
                                  confirmingProposalId !== null || companyStopped || !canUseDesk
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
                                                .map((dep) => (dep > stepIndex ? dep - 1 : dep)),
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

                          {draftError !== undefined && (
                            <div className="banner-warn fw-proposal-error-banner">
                              <span>{draftError.message}</span>
                              {draftError.retryable && (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={
                                    confirmingProposalId !== null || companyStopped || !canUseDesk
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
                                confirmingProposalId !== null || companyStopped || !canUseDesk
                              }
                              onClick={() => void handleConfirmProposal(turn)}
                            >
                              {confirmingProposalId === turn.proposalId
                                ? '正在绑定并派发...'
                                : '确认并派发执行'}
                            </button>
                            {companyStopped && (
                              <span className="founder-hint-muted">
                                公司暂停期间暂不可交办新任务
                              </span>
                            )}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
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
              {approvals.map((item) => (
                <div key={item.approvalId} className="founder-approval-item">
                  <div className="founder-approval-copy">
                    <div className="founder-approval-summary">
                      {item.businessSummary !== undefined && item.businessSummary.trim().length > 0
                        ? item.businessSummary
                        : '待确认的高风险操作'}
                    </div>
                    <div className="founder-approval-meta">
                      有效期至 {formatChineseTime(item.expiresAt)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-emerald btn-sm"
                    disabled={approvingId !== null || companyStopped}
                    onClick={() => void handleApproveDecision(item)}
                  >
                    {approvingId === item.approvalId ? '提交中...' : '同意执行'}
                  </button>
                </div>
              ))}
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
                const completedSteps = task.steps.filter((s) => s.status === 'SUCCEEDED').length;
                const deliverables = deliverablesByTask[task.taskId];
                const isLoadingDeliverables =
                  loadingDeliverableTaskId === task.taskId && deliverables === undefined;
                const deliverableError = deliverableErrorByTask[task.taskId];
                const taskNotice = taskNoticeByTask[task.taskId];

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
                        <span className={`pill ${badge.pillClass}`}>{badge.label}</span>
                      </div>
                      <div className="founder-task-meta">
                        <span>
                          进度：{completedSteps}/{task.steps.length} 步完成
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
