import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent,
} from 'react';
import {
  OpcApiError,
  answerClarificationApi,
  cancelTaskInDeskApi,
  formatUserFacingError,
  issueMediaStreamTicketApi,
  newIdempotencyKey,
  pauseTaskInDeskApi,
  resumeTaskInDeskApi,
  transitionTaskApi,
  uploadFounderAttachmentApi,
  verifyStepApi,
  type AcceptanceCheckDto,
  type CancelExternalActionItemDto,
  type CancelTaskInDeskResponseDto,
  type DeliverableSourceDto,
  type MediaAttachmentPublicDto,
  type MediaStreamTicketDto,
  type OpenClarificationDto,
  type TaskDeliverableStepUserDto,
  type TaskStepDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import { MarkdownView } from '../../components/MarkdownView';
import type { SemanticTone } from '../../design-system/colors';
import {
  AgentAvatar,
  Badge,
  Button,
  ConfirmDialog,
  Drawer,
  EmptyState,
  ErrorState,
  FilePreview,
  LoadingState,
  Progress,
  StatusIndicator,
  Textarea,
  Timeline,
  type DeliverableFileKind,
  type TimelineStageItem,
} from '../../design-system/components';
import {
  buildTaskFingerprint,
  computeRealTaskProgress,
  formatFriendlyUsd,
  formatRelativeTime,
  formatUnavailableDeliverableMessage,
  getStepStatusDisplay,
  getTaskStatusDisplay,
  isTerminalStatus,
  mergeClarificationOptionDraft,
  sanitizeBlockedReasonForUser,
} from '../../design-system/status/status-map';
import { inferMediaDeliverableKind } from '../deliverables/deliverable-helpers';
import { MediaTicketPreview } from '../deliverables/MediaTicketPreview';
import './tasks.css';

export interface TaskDetailPageProps {
  readonly taskId?: string | undefined;
}

interface TaskNoticeState {
  readonly tone: 'info' | 'success' | 'warning' | 'danger';
  readonly text: string;
}

interface UploadedClarificationFile {
  readonly localId: string;
  readonly filename: string;
  readonly status: 'uploading' | 'ready' | 'error';
  readonly progress: number;
  readonly attachment: MediaAttachmentPublicDto | null;
  readonly errorMessage: string | null;
}

interface DeliverableSummaryItem {
  readonly id: string;
  readonly title: string;
  readonly stepId: string;
  readonly stepTitle: string;
  readonly kind: DeliverableFileKind;
  readonly summary: string | null;
  readonly textContent: string | null;
  readonly truncated: boolean;
  readonly attachment: MediaAttachmentPublicDto | null;
  readonly reviewStatus: TaskDeliverableStepUserDto['reviewStatus'];
  readonly planVersion: number | null;
  readonly sourceCount: number;
  readonly updatedAt: string | null;
}

interface AggregatedSourceItem {
  readonly key: string;
  readonly source: DeliverableSourceDto;
  readonly stepTitles: readonly string[];
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function isConflictCasError(err: unknown): boolean {
  return err instanceof OpcApiError && (err.status === 409 || err.code === 'CONFLICT_CAS');
}

function isCompanyStoppedError(err: unknown): boolean {
  return err instanceof OpcApiError && err.code === 'COMPANY_STOPPED';
}

function formatPriorityLabel(priority: number): string {
  if (priority >= 3) {
    return `紧急 (优先级 ${priority})`;
  }
  if (priority === 2) {
    return '高 (优先级 2)';
  }
  if (priority === 1) {
    return '较高 (优先级 1)';
  }
  if (priority === 0) {
    return '常规 (默认)';
  }
  return `低 (优先级 ${priority})`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) {
    return iso;
  }
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  }
  return `${(kb / 1024).toFixed(1)} MB`;
}

function isSafeMediaUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith('/api/media/') && !trimmed.startsWith('//')) {
    return true;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/media/');
    } catch {
      return false;
    }
  }
  return false;
}

function isTicketFresh(ticket: MediaStreamTicketDto | null): ticket is MediaStreamTicketDto {
  if (ticket === null) {
    return false;
  }
  const expMs = Date.parse(ticket.expiresAtIso);
  return Number.isFinite(expMs) && expMs - Date.now() > 5_000;
}

function triggerUrlDownload(url: string, filename: string): void {
  if (typeof document === 'undefined') {
    return;
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function downloadTextAsMarkdownFile(
  title: string,
  textContent: string,
  kind: DeliverableFileKind,
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  const sanitizedBase =
    title
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 80) || 'deliverable';
  const ext = kind === 'table' ? '.csv' : kind === 'markdown' ? '.md' : '.txt';
  const filename = /\.[a-z0-9]{1,8}$/i.test(sanitizedBase)
    ? sanitizedBase
    : `${sanitizedBase}${ext}`;
  const mimeType =
    kind === 'markdown'
      ? 'text/markdown;charset=utf-8'
      : kind === 'table'
        ? 'text/csv;charset=utf-8'
        : 'text/plain;charset=utf-8';
  const blob = new Blob([textContent], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  triggerUrlDownload(objectUrl, filename);
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1500);
}

function mapMediaToPreviewKind(attachment: MediaAttachmentPublicDto): DeliverableFileKind {
  return inferMediaDeliverableKind(attachment).kind;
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
      return '附件';
  }
}

function detectTextDeliverableKind(text: string, title: string): DeliverableFileKind {
  const lowerTitle = title.toLowerCase();
  if (lowerTitle.endsWith('.csv') || lowerTitle.endsWith('.tsv')) {
    return 'table';
  }
  if (/\.(ts|tsx|js|jsx|py|sql|json|yaml|yml|sh|diff|patch|css|html)$/i.test(lowerTitle)) {
    return 'code';
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('diff --git ') || trimmed.startsWith('@@ ')) {
    return 'code';
  }
  return 'markdown';
}

function mapSourceKind(kind: DeliverableSourceDto['kind']): {
  readonly label: string;
  readonly tone: SemanticTone;
} {
  switch (kind) {
    case 'attachment':
      return { label: '上传材料', tone: 'info' };
    case 'memory':
      return { label: '企业记忆', tone: 'success' };
    case 'execution_rag':
      return { label: '执行经验', tone: 'warning' };
    case 'upstream_step':
    default:
      return { label: '上游产出', tone: 'neutral' };
  }
}

function mapAcceptanceCheckStatus(status: AcceptanceCheckDto['status']): {
  readonly label: string;
  readonly tone: SemanticTone;
} {
  switch (status) {
    case 'AUTO_PASSED':
      return { label: '系统已自动核验', tone: 'success' };
    case 'FAILED':
      return { label: '未通过核验', tone: 'danger' };
    case 'NEEDS_USER_REVIEW':
    default:
      return { label: '待你复核确认', tone: 'warning' };
  }
}

function mapReviewStatusBadge(
  reviewStatus: TaskDeliverableStepUserDto['reviewStatus'],
): { readonly label: string; readonly tone: SemanticTone } | null {
  switch (reviewStatus) {
    case 'APPROVED':
      return { label: '已验收通过', tone: 'success' };
    case 'PENDING_REVIEW':
      return { label: '待验收', tone: 'warning' };
    case 'NEEDS_REWORK':
      return { label: '已退回修改', tone: 'info' };
    case 'FAILED':
      return { label: '已驳回', tone: 'danger' };
    case 'NONE':
    default:
      return null;
  }
}

const INTERNAL_POLICY_ROUTING_PATTERN =
  /(策略路由|路由权重|权重策略|默认路由|模型网关|认知策略|推测执行|执行层级|派单依据|routing\s*weight|weight\s*polic|cognitive\s*strateg|speculative\s*run|model\s*gateway|fallback\s*route|execution_tier|policy_?ref|capability_?ref|selection_?reason|rag_?status|fencing_?epoch|submitstepoutcome|worker\s*lease|\bT[0-5]\b)/i;

/**
 * Filters internal policy/routing diagnostics out of user-facing limitations
 * while preserving genuine business limitations in clean Chinese prose.
 */
function sanitizeLimitationsForUser(
  limitations: readonly string[] | undefined,
): readonly string[] {
  if (!limitations || limitations.length === 0) {
    return [];
  }
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of limitations) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (INTERNAL_POLICY_ROUTING_PATTERN.test(trimmed)) {
      continue;
    }
    const stripped = trimmed.replace(/^[A-Z][A-Z0-9_]{3,}:\s*/, '').trim();
    if (stripped.length > 0 && !seen.has(stripped)) {
      seen.add(stripped);
      cleaned.push(stripped);
    }
  }
  return cleaned;
}

function sanitizeNarrativeText(text: string | null | undefined): string | null {
  if (!text) {
    return null;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (
    /FENCING_EPOCH_STALE|SubmitStepOutcome|worker lease|BUDGET_INSUFFICIENT|BUDGET_EXCEEDED|NO_FEASIBLE_PROFILE|ORCHESTRATION_PERMISSION_MISSING|SEPARATION_OF_DUTIES|HALTED_LOOP|HALTED_MAX_ITERATIONS|COMPANY_STOPPED/i.test(
      trimmed,
    )
  ) {
    return sanitizeBlockedReasonForUser(trimmed);
  }
  return trimmed.replace(/^[A-Z][A-Z0-9_]{3,}:\s*/, '');
}

function formatCancelExternalActionItem(item: CancelExternalActionItemDto): string {
  if (typeof item === 'string') {
    return item;
  }
  if (item.summary !== undefined && item.summary.trim().length > 0) {
    return item.summary.trim();
  }
  const parts = [item.capabilityRef, item.targetRef, item.status].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  if (parts.length > 0) {
    return parts.join(' · ');
  }
  return item.actionIntentId ?? '外部操作';
}

function mergeCancelExternalActions(receipt: CancelTaskInDeskResponseDto): readonly string[] {
  const combined = [
    ...(receipt.confirmedExternalActions ?? []),
    ...(receipt.committedExternalActions ?? []),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of combined) {
    const label = formatCancelExternalActionItem(item);
    if (!seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

function formatCapabilityDisplay(capabilityRef: string | null | undefined): string | null {
  if (!capabilityRef) {
    return null;
  }
  const trimmed = capabilityRef.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('browser') || lower.includes('web')) return '网页调研与浏览工具';
  if (lower.includes('search')) return '信息检索工具';
  if (lower.includes('email') || lower.includes('mail')) return '邮件协作工具';
  if (lower.includes('payment') || lower.includes('billing')) return '财务与支付工具';
  if (lower.includes('code') || lower.includes('repo') || lower.includes('git')) return '代码研发工具';
  if (lower.includes('doc') || lower.includes('write') || lower.includes('markdown')) return '文档撰写工具';
  if (lower.includes('media') || lower.includes('image') || lower.includes('video')) return '多媒体生成工具';
  if (lower.includes('mcp')) return '外部连接器工具';
  return '专业执行工具';
}

/* ── Self-Contained Authenticated Media Card (INV-7 Isolated 401 Handling) ── */

interface TaskMediaCardProps {
  readonly attachment: MediaAttachmentPublicDto;
  readonly token: string;
  readonly sessionGen: number;
  readonly getLiveSessionGen: () => number;
  readonly onBearerUnauthorized: (expectedSessionGen?: number) => void;
  readonly onOpenDrawerPreview?: ((attachment: MediaAttachmentPublicDto) => void) | undefined;
}

function TaskMediaCard({
  attachment,
  token,
  sessionGen,
  getLiveSessionGen,
  onBearerUnauthorized,
  onOpenDrawerPreview,
}: TaskMediaCardProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const ticketRef = useRef<MediaStreamTicketDto | null>(null);
  const retriedOnceRef = useRef<boolean>(false);

  const [visible, setVisible] = useState<boolean>(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [ticket, setTicket] = useState<MediaStreamTicketDto | null>(null);
  const [loadingTicket, setLoadingTicket] = useState<boolean>(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [mediaFailed, setMediaFailed] = useState<boolean>(false);
  const [downloading, setDownloading] = useState<boolean>(false);

  const isInlinePlayable =
    attachment.mediaKind === 'image' ||
    attachment.mediaKind === 'video' ||
    attachment.mediaKind === 'audio';

  const requestTicket = useCallback(async (): Promise<MediaStreamTicketDto | null> => {
    const reqGen = getLiveSessionGen();
    if (token.trim().length === 0) {
      return null;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoadingTicket(true);
    setTicketError(null);
    setMediaFailed(false);

    try {
      const issued = await issueMediaStreamTicketApi(
        token,
        attachment.attachmentId,
        controller.signal,
      );
      if (getLiveSessionGen() !== reqGen || controller.signal.aborted) {
        return null;
      }
      if (!isSafeMediaUrl(issued.url) || !isSafeMediaUrl(issued.downloadUrl)) {
        setTicketError('受控媒体链接校验失败，请重试。');
        return null;
      }
      ticketRef.current = issued;
      setTicket(issued);
      return issued;
    } catch (err: unknown) {
      if (getLiveSessionGen() !== reqGen || controller.signal.aborted || isAbortError(err)) {
        return null;
      }
      // Bearer 401 on POST /api/media/:id/stream-ticket follows standard Bearer auth rule
      if (isUnauthorizedApiError(err)) {
        onBearerUnauthorized(reqGen);
        return null;
      }
      setTicketError('媒体预览凭据获取失败，可点击重试。');
      return null;
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setLoadingTicket(false);
      }
    }
  }, [attachment.attachmentId, getLiveSessionGen, onBearerUnauthorized, token]);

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
      { rootMargin: '200px 0px', threshold: 0.01 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    ticketRef.current = null;
    retriedOnceRef.current = false;
    setTicket(null);
    setTicketError(null);
    setMediaFailed(false);
  }, [attachment.attachmentId, token, sessionGen]);

  useEffect(() => {
    if (!visible || !isInlinePlayable || token.trim().length === 0) {
      return;
    }
    if (ticketRef.current !== null) {
      return;
    }
    void requestTicket();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [isInlinePlayable, requestTicket, token, visible]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  // INV-7: Media content-ticket 401/playback error triggers ONLY a bounded single local renewal
  // and NEVER triggers global Bearer session logout.
  const handleMediaElementError = useCallback(() => {
    if (!retriedOnceRef.current) {
      retriedOnceRef.current = true;
      void requestTicket();
      return;
    }
    setMediaFailed(true);
  }, [requestTicket]);

  const handleDownload = useCallback(
    async (event?: MouseEvent<HTMLButtonElement>): Promise<void> => {
      event?.preventDefault();
      if (downloading) {
        return;
      }
      setDownloading(true);
      try {
        const usable = isTicketFresh(ticketRef.current)
          ? ticketRef.current
          : await requestTicket();
        if (usable !== null && isSafeMediaUrl(usable.downloadUrl)) {
          triggerUrlDownload(usable.downloadUrl, attachment.filename);
        }
      } finally {
        setDownloading(false);
      }
    },
    [attachment.filename, downloading, requestTicket],
  );

  const kindLabel = getMediaKindLabel(attachment.mediaKind);
  const sizeText = formatFileSize(attachment.byteLength);

  return (
    <div ref={containerRef} className="td-media-card">
      {isInlinePlayable && (
        <div className="td-media-stage">
          {ticketError !== null ? (
            <div className="td-media-placeholder">
              <span>{ticketError}</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  retriedOnceRef.current = false;
                  void requestTicket();
                }}
              >
                重新加载
              </Button>
            </div>
          ) : mediaFailed ? (
            <div className="td-media-placeholder">
              <span>在线预览暂不可用，可重试或直接下载查看。</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  retriedOnceRef.current = false;
                  void requestTicket();
                }}
              >
                重试预览
              </Button>
            </div>
          ) : ticket === null ? (
            <div className="td-media-placeholder">
              <span>
                {loadingTicket ? `正在获取${kindLabel}安全预览…` : `准备加载${kindLabel}预览…`}
              </span>
            </div>
          ) : attachment.mediaKind === 'image' ? (
            <img
              src={ticket.url}
              alt={attachment.filename}
              className="td-media-img"
              loading="lazy"
              onError={handleMediaElementError}
            />
          ) : attachment.mediaKind === 'video' ? (
            <video
              controls
              preload="metadata"
              className="td-media-video"
              src={ticket.url}
              onError={handleMediaElementError}
            />
          ) : (
            <audio
              controls
              preload="metadata"
              className="td-media-audio"
              src={ticket.url}
              onError={handleMediaElementError}
            />
          )}
        </div>
      )}

      <div className="td-media-info">
        <span className="td-media-filename" title={attachment.filename}>
          {attachment.filename}
        </span>
        <span className="td-media-meta">
          {kindLabel}
          {sizeText.length > 0 ? ` · ${sizeText}` : ''}
        </span>
      </div>

      <div className="td-media-actions">
        {onOpenDrawerPreview !== undefined && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpenDrawerPreview(attachment)}
          >
            预览
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          loading={downloading}
          onClick={(e) => void handleDownload(e)}
        >
          下载
        </Button>
      </div>
    </div>
  );
}

/* ── Main Task Detail Page ─────────────────────────────────────────────────── */

export function TaskDetailPage({ taskId: propTaskId }: TaskDetailPageProps) {
  const { route, navigate } = useRouter();
  const { token, session, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const {
    overview,
    approvals,
    guardState,
    guardStale,
    coreForbidden,
    overviewRefreshSeq,
    refreshCore,
    markGuardStale,
    userDeliverablesByTask,
    taskDetailsByTask,
    taskErrorsByTask,
    revalidatingDeliverablesByTask,
    loadUserDeliverables,
    loadTaskDetailById,
    invalidateTaskCache,
  } = useWorkspaceData();

  const resolvedTaskId =
    propTaskId !== undefined && propTaskId.trim().length > 0
      ? propTaskId.trim()
      : route.space === 'workspace' && route.page === 'task-detail'
        ? route.taskId
        : '';

  const overviewTask = useMemo(
    () => overview?.tasks.find((item) => item.taskId === resolvedTaskId) ?? null,
    [overview, resolvedTaskId],
  );
  const overviewTaskFingerprint = useMemo(
    () => (overviewTask !== null ? buildTaskFingerprint(overviewTask) : ''),
    [overviewTask],
  );
  const isInOverview = overviewTask !== null;

  const detailTask = taskDetailsByTask[resolvedTaskId] ?? null;
  const deliverables = userDeliverablesByTask[resolvedTaskId] ?? null;
  const resourceError = taskErrorsByTask[resolvedTaskId] ?? null;

  // Prefer direct-fetched TaskDetailDto, falling back to overview TaskDto
  const task = detailTask ?? overviewTask;

  const [revalidatingTask, setRevalidatingTask] = useState<boolean>(false);
  const [hasLoadedOnceForKey, setHasLoadedOnceForKey] = useState<string | null>(null);
  const [manualRefreshing, setManualRefreshing] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<boolean>(false);

  // Task-level control state
  const [taskActionBusy, setTaskActionBusy] = useState<boolean>(false);
  const [taskNotice, setTaskNotice] = useState<TaskNoticeState | null>(null);
  const [cancelDialogOpen, setCancelDialogOpen] = useState<boolean>(false);
  const [cancelReason, setCancelReason] = useState<string>('');
  const [cancelReceipt, setCancelReceipt] = useState<CancelTaskInDeskResponseDto | null>(null);

  // Per-step verification state
  const [verifyingStepId, setVerifyingStepId] = useState<string | null>(null);
  const [rejectConfirm, setRejectConfirm] = useState<{
    readonly stepId: string;
    readonly stepTitle: string;
    readonly resultId: string;
  } | null>(null);
  const [verifyNotesByStep, setVerifyNotesByStep] = useState<Readonly<Record<string, string>>>({});
  const [verifyNoticeByStep, setVerifyNoticeByStep] = useState<
    Readonly<Record<string, TaskNoticeState>>
  >({});

  const currentTargetKey = resolvedTaskId.length > 0 ? `${sessionGen}::${resolvedTaskId}` : '';
  const isRevalidating =
    revalidatingTask || Boolean(revalidatingDeliverablesByTask[resolvedTaskId]);
  const hasLoadedOnce =
    currentTargetKey.length > 0 && hasLoadedOnceForKey === currentTargetKey;

  useEffect(() => {
    if (rejectConfirm === null || isRevalidating) {
      return;
    }
    const match = deliverables?.steps.find((s) => s.stepId === rejectConfirm.stepId);
    const isVerifying =
      match !== undefined &&
      (match.status.toUpperCase() === 'VERIFYING' || match.reviewStatus === 'PENDING_REVIEW');
    const currentResultId = match?.resultId?.trim() ?? '';
    if (!isVerifying || currentResultId !== rejectConfirm.resultId.trim()) {
      const staleText = `步骤「${rejectConfirm.stepTitle}」的交付成果已刷新或状态已变更，原结果凭据已失效。请重新审阅最新成果后再确认驳回。`;
      setVerifyNoticeByStep((prev) => ({
        ...prev,
        [rejectConfirm.stepId]: {
          tone: 'warning',
          text: staleText,
        },
      }));
      if (!isVerifying) {
        setTaskNotice({ tone: 'warning', text: staleText });
      }
      setRejectConfirm(null);
    }
  }, [deliverables?.steps, isRevalidating, rejectConfirm]);

  // Clarification reply & file upload state
  const [clarDraftById, setClarDraftById] = useState<Readonly<Record<string, string>>>({});
  const [clarErrorById, setClarErrorById] = useState<Readonly<Record<string, string>>>({});
  const [clarUploadsById, setClarUploadsById] = useState<
    Readonly<Record<string, readonly UploadedClarificationFile[]>>
  >({});
  const [answeringClarId, setAnsweringClarId] = useState<string | null>(null);
  const fileInputMapRef = useRef<Map<string, HTMLInputElement>>(new Map());

  // Deliverable Preview Drawer state
  const [previewItem, setPreviewItem] = useState<DeliverableSummaryItem | null>(null);
  const [downloadingMediaId, setDownloadingMediaId] = useState<string | null>(null);

  const activeTaskIdRef = useRef<string>(resolvedTaskId);
  activeTaskIdRef.current = resolvedTaskId;
  const forbiddenRef = useRef<boolean>(resourceError?.forbiddenOrNotFound === true);
  forbiddenRef.current = resourceError?.forbiddenOrNotFound === true;
  const lastFetchedTargetRef = useRef<string>('');
  const lastForcedEntryKeyRef = useRef<string>('');
  const activeTaskLoadCountRef = useRef<{ key: string; count: number }>({ key: '', count: 0 });
  const mutationAbortRef = useRef<AbortController | null>(null);
  const timelineSectionRef = useRef<HTMLElement | null>(null);
  const firstVerifyingStepRef = useRef<HTMLLIElement | null>(null);

  const beginTaskReload = useCallback((targetKey: string): (() => void) => {
    if (activeTaskLoadCountRef.current.key !== targetKey) {
      activeTaskLoadCountRef.current = { key: targetKey, count: 0 };
    }
    activeTaskLoadCountRef.current = {
      key: targetKey,
      count: activeTaskLoadCountRef.current.count + 1,
    };
    setRevalidatingTask(true);

    let ended = false;
    return () => {
      if (ended) {
        return;
      }
      ended = true;
      if (activeTaskLoadCountRef.current.key === targetKey) {
        const nextCount = Math.max(0, activeTaskLoadCountRef.current.count - 1);
        activeTaskLoadCountRef.current = { key: targetKey, count: nextCount };
        setRevalidatingTask(nextCount > 0);
      }
    };
  }, []);

  // Reset transient page state when switching taskId or session
  useEffect(() => {
    mutationAbortRef.current?.abort();
    mutationAbortRef.current = null;
    const nextTargetKey = resolvedTaskId.length > 0 ? `${sessionGen}::${resolvedTaskId}` : '';
    activeTaskLoadCountRef.current = { key: nextTargetKey, count: 0 };
    if (resolvedTaskId.length === 0) {
      lastForcedEntryKeyRef.current = '';
    }

    setRevalidatingTask(false);
    setHasLoadedOnceForKey((curr) => (curr === nextTargetKey ? curr : null));
    setTaskNotice(null);
    setCancelDialogOpen(false);
    setCancelReason('');
    setCancelReceipt(null);
    setVerifyingStepId(null);
    setRejectConfirm(null);
    setVerifyNotesByStep({});
    setVerifyNoticeByStep({});
    setClarDraftById({});
    setClarErrorById({});
    setClarUploadsById({});
    setAnsweringClarId(null);
    setPreviewItem(null);
    setCopiedId(false);
  }, [resolvedTaskId, sessionGen]);

  useEffect(() => {
    return () => {
      mutationAbortRef.current?.abort();
    };
  }, []);

  // Load both task detail & user deliverables on mount, taskId change,
  // overview fingerprint change, or overviewRefreshSeq change (when outside 100-task overview).
  const offOverviewSeqTrigger = isInOverview ? 0 : overviewRefreshSeq;

  useEffect(() => {
    if (resolvedTaskId.length === 0 || token.trim().length === 0) {
      return;
    }

    const targetKey = `${sessionGen}::${resolvedTaskId}`;
    const isForcedEntry = lastForcedEntryKeyRef.current !== targetKey;
    const isSameTarget = lastFetchedTargetRef.current === targetKey;
    // Avoid spamming background 403/404 polling ticks for an already-denied/missing off-overview task
    if (!isForcedEntry && isSameTarget && forbiddenRef.current) {
      return;
    }
    lastFetchedTargetRef.current = targetKey;

    const controller = new AbortController();
    const reqGen = getLiveSessionGen();
    const reqTaskId = resolvedTaskId;
    const end = beginTaskReload(targetKey);
    let finalized = false;
    const finalize = (): void => {
      if (finalized) {
        return;
      }
      finalized = true;
      end();
    };

    void (async () => {
      try {
        await Promise.allSettled([
          loadTaskDetailById(reqTaskId, {
            signal: controller.signal,
            ...(isForcedEntry ? { force: true } : {}),
          }),
          loadUserDeliverables(reqTaskId, {
            signal: controller.signal,
            ...(isForcedEntry ? { force: true } : {}),
          }),
        ]);
        if (
          !controller.signal.aborted &&
          getLiveSessionGen() === reqGen &&
          activeTaskIdRef.current === reqTaskId
        ) {
          lastForcedEntryKeyRef.current = targetKey;
          setHasLoadedOnceForKey(targetKey);
        }
      } finally {
        finalize();
      }
    })();

    return () => {
      controller.abort();
      finalize();
    };
  }, [
    resolvedTaskId,
    token,
    sessionGen,
    overviewTaskFingerprint,
    offOverviewSeqTrigger,
    beginTaskReload,
    getLiveSessionGen,
    loadTaskDetailById,
    loadUserDeliverables,
  ]);

  const reloadTaskDetailsAndDeliverables = useCallback(async (): Promise<void> => {
    if (resolvedTaskId.length === 0) {
      return;
    }
    const reqGen = getLiveSessionGen();
    const reqTaskId = resolvedTaskId;
    const targetKey = `${reqGen}::${reqTaskId}`;
    const end = beginTaskReload(targetKey);
    try {
      invalidateTaskCache(reqTaskId);
      await Promise.allSettled([
        loadTaskDetailById(reqTaskId, { force: true }),
        loadUserDeliverables(reqTaskId, { force: true }),
      ]);
      if (getLiveSessionGen() === reqGen && activeTaskIdRef.current === reqTaskId) {
        setHasLoadedOnceForKey(targetKey);
      }
    } finally {
      end();
    }
  }, [
    beginTaskReload,
    getLiveSessionGen,
    invalidateTaskCache,
    loadTaskDetailById,
    loadUserDeliverables,
    resolvedTaskId,
  ]);

  const forceReloadTask = useCallback(
    async (expectedSessionGen?: number): Promise<void> => {
      if (resolvedTaskId.length === 0) {
        return;
      }
      const reqGen = expectedSessionGen ?? getLiveSessionGen();
      const reqTaskId = resolvedTaskId;
      const targetKey = `${reqGen}::${reqTaskId}`;
      const end = beginTaskReload(targetKey);
      try {
        invalidateTaskCache(reqTaskId);
        await Promise.allSettled([
          loadTaskDetailById(reqTaskId, { force: true }),
          loadUserDeliverables(reqTaskId, { force: true }),
          refreshCore(reqGen),
        ]);
        if (getLiveSessionGen() === reqGen && activeTaskIdRef.current === reqTaskId) {
          setHasLoadedOnceForKey(targetKey);
        }
      } finally {
        end();
      }
    },
    [
      beginTaskReload,
      getLiveSessionGen,
      invalidateTaskCache,
      loadTaskDetailById,
      loadUserDeliverables,
      refreshCore,
      resolvedTaskId,
    ],
  );

  const handleManualRefresh = useCallback(async (): Promise<void> => {
    if (manualRefreshing || isRevalidating || resolvedTaskId.length === 0) {
      return;
    }
    setManualRefreshing(true);
    try {
      await forceReloadTask();
    } finally {
      setManualRefreshing(false);
    }
  }, [forceReloadTask, isRevalidating, manualRefreshing, resolvedTaskId]);

  // Derived task display data
  const taskPendingApprovals = useMemo(
    () => approvals.filter((item) => item.taskId === resolvedTaskId),
    [approvals, resolvedTaskId],
  );
  const openClarifications = deliverables?.openClarifications ?? [];
  const supersededSteps = deliverables?.supersededSteps ?? [];
  const inputAttachments = deliverables?.inputAttachments ?? [];

  const effectiveTitle = deliverables?.title ?? task?.title ?? resolvedTaskId;
  const effectiveGoal = deliverables?.goal ?? task?.goal ?? '';
  const effectiveStatus = (deliverables?.status ?? task?.status ?? '').toUpperCase();
  const effectivePaused = deliverables?.paused ?? task?.paused ?? false;
  const effectiveVersion = deliverables?.version ?? task?.version ?? 1;
  const effectivePlanVersion = deliverables?.planVersion ?? task?.planVersion ?? 1;
  const effectiveCriteria = deliverables?.acceptanceCriteria ?? task?.acceptanceCriteria ?? [];
  const isTerminal = isTerminalStatus(effectiveStatus) || effectiveStatus === 'CANCELLING';

  const mutationsDisabledByGuard = guardState !== 'active' || guardStale;

  const taskStepsById = useMemo(() => {
    const map = new Map<string, TaskStepDto>();
    if (task !== null) {
      for (const step of task.steps) {
        map.set(step.stepId, step);
      }
    }
    return map;
  }, [task]);

  const progressStepsSource = useMemo<readonly TaskStepDto[]>(() => {
    if (task !== null && task.steps.length > 0) {
      return task.steps;
    }
    if (deliverables !== null && deliverables.steps.length > 0) {
      return deliverables.steps.map((step) => ({
        stepId: step.stepId,
        stepKey: step.stepId,
        title: step.title,
        executionTier: 'T1',
        capabilityRef: null,
        status: step.status,
        epoch: step.diagnostics?.epoch ?? 1,
        maxRetries: 1,
        retryCount: 0,
        assignedPrincipalId: null,
        envelopeId: null,
        version: 1,
        inActivePlan: true,
        ...(step.blockedNextAction !== undefined ? { blockedReason: step.blockedNextAction } : {}),
      }));
    }
    return [];
  }, [deliverables, task]);

  const progress = useMemo(
    () => computeRealTaskProgress({ steps: progressStepsSource }),
    [progressStepsSource],
  );

  const taskStatusDisplay = useMemo(
    () =>
      getTaskStatusDisplay(
        {
          status: effectiveStatus || 'READY',
          paused: effectivePaused,
          steps: progressStepsSource,
          ...(deliverables?.businessStatus !== undefined
            ? { businessStatus: deliverables.businessStatus }
            : {}),
        },
        {
          pendingApprovalCount: taskPendingApprovals.length,
          openClarificationCount: openClarifications.length,
        },
      ),
    [
      deliverables?.businessStatus,
      effectivePaused,
      effectiveStatus,
      openClarifications.length,
      progressStepsSource,
      taskPendingApprovals.length,
    ],
  );

  // Resolve budget envelope balance if an active step references an envelope present in overview
  const linkedEnvelopeFreeText = useMemo(() => {
    if (overview === null || task === null) {
      return null;
    }
    const envelopeId = task.steps.find((s) => s.inActivePlan !== false && s.envelopeId)?.envelopeId;
    if (!envelopeId) {
      return null;
    }
    const envelope = overview.budgets.envelopes.find((e) => e.envelopeId === envelopeId);
    return envelope !== undefined ? formatFriendlyUsd(envelope.freeMicroUsd) : null;
  }, [overview, task]);

  const canCompleteTask =
    !isTerminal &&
    (deliverables?.canCompleteTask === true ||
      effectiveStatus === 'VERIFYING' ||
      (progress.totalActiveSteps > 0 && progress.completedSteps === progress.totalActiveSteps));

  const hasPendingReviewDeliverable =
    !isTerminal &&
    (effectiveStatus === 'VERIFYING' || progress.verifyingSteps > 0) &&
    (progress.verifyingSteps > 0 ||
      (deliverables?.steps.some(
        (s) => s.status.toUpperCase() === 'VERIFYING' || s.reviewStatus === 'PENDING_REVIEW',
      ) ??
        false));

  const canStartTask = effectiveStatus === 'DRAFT';
  const canPauseTask = !isTerminal && effectiveStatus !== 'DRAFT' && !effectivePaused;
  const canResumeTask = !isTerminal && effectivePaused;
  const canCancelTask = !isTerminal;

  // Build deliverable summaries & aggregated citations
  const deliverableSummaries = useMemo<readonly DeliverableSummaryItem[]>(() => {
    if (deliverables === null) {
      return [];
    }
    const items: DeliverableSummaryItem[] = [];
    for (const step of deliverables.steps) {
      const hasText =
        step.deliverableText !== null && step.deliverableText.trim().length > 0;
      if (hasText) {
        const text = step.deliverableText!;
        items.push({
          id: `text:${step.stepId}`,
          title: `${step.title} · 成果文档`,
          stepId: step.stepId,
          stepTitle: step.title,
          kind: detectTextDeliverableKind(text, step.title),
          summary: step.summary,
          textContent: text,
          truncated: step.deliverableTruncated,
          attachment: null,
          reviewStatus: step.reviewStatus,
          planVersion: step.planVersion ?? null,
          sourceCount: step.sources?.length ?? 0,
          updatedAt: step.submittedAtIso,
        });
      }

      const mediaList = step.mediaDeliverables ?? [];
      for (const att of mediaList) {
        items.push({
          id: `media:${att.attachmentId}`,
          title: att.filename,
          stepId: step.stepId,
          stepTitle: step.title,
          kind: mapMediaToPreviewKind(att),
          summary: att.summary ?? step.summary,
          textContent: null,
          truncated: false,
          attachment: att,
          reviewStatus: step.reviewStatus,
          planVersion: step.planVersion ?? null,
          sourceCount: step.sources?.length ?? 0,
          updatedAt: att.createdAtIso || step.submittedAtIso,
        });
      }
    }
    return items;
  }, [deliverables]);

  const isInternalRuntimeDiagnosticSource = (src: DeliverableSourceDto): boolean => {
    const combined = `${src.title} ${src.excerptSummary ?? ''} ${src.sourceRef ?? ''}`;
    return /\[FAILURE_WARNING\]|FENCING_EPOCH_STALE|SubmitStepOutcome|worker lease with current fencing epoch/i.test(
      combined,
    );
  };

  const aggregatedSources = useMemo<readonly AggregatedSourceItem[]>(() => {
    if (deliverables === null) {
      return [];
    }
    const map = new Map<string, { source: DeliverableSourceDto; stepTitles: string[] }>();
    for (const step of deliverables.steps) {
      for (const src of step.sources ?? []) {
        if (isInternalRuntimeDiagnosticSource(src)) {
          continue;
        }
        const key = `${src.kind}::${src.id}::${src.title.trim()}`;
        const existing = map.get(key);
        if (existing !== undefined) {
          if (!existing.stepTitles.includes(step.title)) {
            existing.stepTitles.push(step.title);
          }
        } else {
          map.set(key, { source: src, stepTitles: [step.title] });
        }
      }
    }
    return Array.from(map.entries()).map(([key, entry]) => ({
      key,
      source: entry.source,
      stepTitles: entry.stepTitles,
    }));
  }, [deliverables]);

  const resolveStepDisplayName = useCallback(
    (stepKeyOrId: string): string => {
      const fromTask = task?.steps.find(
        (s) => s.stepKey === stepKeyOrId || s.stepId === stepKeyOrId,
      );
      if (fromTask !== undefined) {
        return fromTask.title;
      }
      const fromDeliv = deliverables?.steps.find((s) => s.stepId === stepKeyOrId);
      if (fromDeliv !== undefined) {
        return fromDeliv.title;
      }
      const fromSuperseded = supersededSteps.find((s) => s.stepId === stepKeyOrId);
      if (fromSuperseded !== undefined) {
        return fromSuperseded.title;
      }
      return stepKeyOrId;
    },
    [deliverables?.steps, supersededSteps, task?.steps],
  );

  /* ── Task Control Mutation Handlers ── */

  const handleTaskTransition = useCallback(
    async (targetStatus: 'READY' | 'COMPLETED'): Promise<void> => {
      if (
        mutationsDisabledByGuard ||
        taskActionBusy ||
        verifyingStepId !== null ||
        resolvedTaskId.length === 0 ||
        token.trim().length === 0
      ) {
        return;
      }
      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setTaskActionBusy(true);
      setTaskNotice(null);

      try {
        await transitionTaskApi(token, resolvedTaskId, targetStatus, effectiveVersion, {
          reason:
            targetStatus === 'READY'
              ? '用户在任务详情页启动执行'
              : '用户在任务详情页确认结案',
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted) {
          return;
        }
        setTaskNotice({
          tone: 'success',
          text:
            targetStatus === 'READY'
              ? '任务已派发启动，AI 团队即将认领并推进执行。'
              : '任务已确认结案，所有交付成果均已保留归档。',
        });
        await forceReloadTask(reqGen);
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err)) {
          markGuardStale(reqGen);
          setTaskNotice({
            tone: 'warning',
            text: '工作空间已触发紧急暂停，已刷新最新状态。',
          });
          return;
        }
        if (isConflictCasError(err)) {
          markGuardStale(reqGen);
          setTaskNotice({
            tone: 'warning',
            text: '任务状态已更新，已自动刷新最新进度，请确认后再操作。',
          });
          await reloadTaskDetailsAndDeliverables();
          return;
        }
        setTaskNotice({
          tone: 'danger',
          text: formatUserFacingError(err),
        });
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setTaskActionBusy(false);
        }
      }
    },
    [
      effectiveVersion,
      forceReloadTask,
      getLiveSessionGen,
      handleUnauthorized,
      markGuardStale,
      mutationsDisabledByGuard,
      reloadTaskDetailsAndDeliverables,
      resolvedTaskId,
      taskActionBusy,
      token,
      verifyingStepId,
    ],
  );

  const handlePauseOrResume = useCallback(
    async (action: 'pause' | 'resume'): Promise<void> => {
      if (
        mutationsDisabledByGuard ||
        taskActionBusy ||
        verifyingStepId !== null ||
        resolvedTaskId.length === 0 ||
        token.trim().length === 0
      ) {
        return;
      }
      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setTaskActionBusy(true);
      setTaskNotice(null);

      try {
        if (action === 'pause') {
          await pauseTaskInDeskApi(
            token,
            resolvedTaskId,
            {
              expectedVersion: effectiveVersion,
              reason: '用户在任务详情页暂停执行',
              idempotencyKey: newIdempotencyKey(),
            },
            controller.signal,
          );
        } else {
          await resumeTaskInDeskApi(
            token,
            resolvedTaskId,
            {
              expectedVersion: effectiveVersion,
              idempotencyKey: newIdempotencyKey(),
            },
            controller.signal,
          );
        }
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted) {
          return;
        }
        setTaskNotice({
          tone: 'success',
          text:
            action === 'pause'
              ? '任务已暂停执行，你可随时点击「恢复执行」继续推进。'
              : '任务已恢复执行，AI 将继续按当前计划推进。',
        });
        await forceReloadTask(reqGen);
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err)) {
          markGuardStale(reqGen);
          setTaskNotice({
            tone: 'warning',
            text: '工作空间已触发紧急暂停，已刷新最新状态。',
          });
          return;
        }
        if (isConflictCasError(err)) {
          markGuardStale(reqGen);
          setTaskNotice({
            tone: 'warning',
            text: '任务版本已发生变化，已自动刷新最新状态，请核对后再试。',
          });
          await reloadTaskDetailsAndDeliverables();
          return;
        }
        setTaskNotice({
          tone: 'danger',
          text: formatUserFacingError(err),
        });
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setTaskActionBusy(false);
        }
      }
    },
    [
      effectiveVersion,
      forceReloadTask,
      getLiveSessionGen,
      handleUnauthorized,
      markGuardStale,
      mutationsDisabledByGuard,
      reloadTaskDetailsAndDeliverables,
      resolvedTaskId,
      taskActionBusy,
      token,
      verifyingStepId,
    ],
  );

  const handleConfirmCancelTask = useCallback(async (): Promise<void> => {
    if (
      mutationsDisabledByGuard ||
      taskActionBusy ||
      resolvedTaskId.length === 0 ||
      token.trim().length === 0
    ) {
      return;
    }
    const reqGen = getLiveSessionGen();
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;

    setTaskActionBusy(true);
    setTaskNotice(null);

    const trimmedReason = cancelReason.trim() || '用户在任务详情页取消任务';

    try {
      const receipt = await cancelTaskInDeskApi(
        token,
        resolvedTaskId,
        {
          expectedVersion: effectiveVersion,
          reason: trimmedReason,
          idempotencyKey: newIdempotencyKey(),
        },
        controller.signal,
      );
      if (getLiveSessionGen() !== reqGen || controller.signal.aborted) {
        return;
      }
      setCancelDialogOpen(false);
      setCancelReason('');
      setCancelReceipt(receipt);
      setTaskNotice({
        tone: 'info',
        text: '任务已取消，下方已如实展示中止步骤、保留步骤及外部操作回执。',
      });
      await forceReloadTask(reqGen);
    } catch (err: unknown) {
      if (getLiveSessionGen() !== reqGen || controller.signal.aborted || isAbortError(err)) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      setCancelDialogOpen(false);
      if (isCompanyStoppedError(err)) {
        markGuardStale(reqGen);
        setTaskNotice({
          tone: 'warning',
          text: '工作空间已触发紧急暂停，已刷新最新状态。',
        });
        return;
      }
      if (isConflictCasError(err)) {
        markGuardStale(reqGen);
        setTaskNotice({
          tone: 'warning',
          text: '任务状态已发生变化，已自动刷新最新进度，请确认后再决定是否取消。',
        });
        await reloadTaskDetailsAndDeliverables();
        return;
      }
      setTaskNotice({
        tone: 'danger',
        text: formatUserFacingError(err),
      });
    } finally {
      if (mutationAbortRef.current === controller) {
        mutationAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setTaskActionBusy(false);
      }
    }
  }, [
    cancelReason,
    effectiveVersion,
    forceReloadTask,
    getLiveSessionGen,
    handleUnauthorized,
    markGuardStale,
    mutationsDisabledByGuard,
    reloadTaskDetailsAndDeliverables,
    resolvedTaskId,
    taskActionBusy,
    token,
  ]);

  /* ── Step Verification Handler (INV-3 Strict expectedResultId Binding) ── */

  const handleVerifyStep = useCallback(
    async (step: TaskDeliverableStepUserDto, verdict: 'PASS' | 'RETRY' | 'FAIL'): Promise<void> => {
      if (isRevalidating) {
        return;
      }
      if (
        mutationsDisabledByGuard ||
        verifyingStepId !== null ||
        taskActionBusy ||
        token.trim().length === 0 ||
        step.resultId === null ||
        step.resultId.trim().length === 0
      ) {
        return;
      }

      const expectedResultId = step.resultId.trim();
      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setVerifyingStepId(step.stepId);
      setVerifyNoticeByStep((prev) => {
        if (!(step.stepId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[step.stepId];
        return next;
      });

      const trimmedNotes = (verifyNotesByStep[step.stepId] ?? '').trim();
      const evidenceRef = `console-task-detail:${verdict.toLowerCase()}:${expectedResultId}`;

      try {
        await verifyStepApi(token, step.stepId, verdict, evidenceRef, {
          expectedResultId,
          ...(trimmedNotes.length > 0 ? { notes: trimmedNotes } : {}),
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted) {
          return;
        }
        setVerifyNotesByStep((prev) => {
          if (!(step.stepId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[step.stepId];
          return next;
        });
        const okText =
          verdict === 'PASS'
            ? '已确认该步骤验收通过。'
            : verdict === 'RETRY'
              ? '已退回该步骤，AI 将结合你的要求重新调整。'
              : '已将该步骤驳回标记为失败。';
        setVerifyNoticeByStep((prev) => ({
          ...prev,
          [step.stepId]: { tone: 'success', text: okText },
        }));
        await forceReloadTask(reqGen);
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err)) {
          markGuardStale(reqGen);
          setVerifyNoticeByStep((prev) => ({
            ...prev,
            [step.stepId]: {
              tone: 'warning',
              text: '工作空间已触发紧急暂停，已刷新最新状态。',
            },
          }));
          return;
        }
        // INV-3: On 409 CONFLICT_CAS, refresh deliverables, clear pending verdict state,
        // and display stale-result notice requiring fresh human confirmation.
        if (isConflictCasError(err)) {
          markGuardStale(reqGen);
          setVerifyNotesByStep((prev) => {
            if (!(step.stepId in prev)) {
              return prev;
            }
            const next = { ...prev };
            delete next[step.stepId];
            return next;
          });
          setVerifyNoticeByStep((prev) => ({
            ...prev,
            [step.stepId]: {
              tone: 'warning',
              text: '该步骤的交付成果已更新（版本冲突），已为你自动刷新最新内容。请重新审阅最新成果后再确认验收决定。',
            },
          }));
          await reloadTaskDetailsAndDeliverables();
          return;
        }
        setVerifyNoticeByStep((prev) => ({
          ...prev,
          [step.stepId]: {
            tone: 'danger',
            text: formatUserFacingError(err),
          },
        }));
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setVerifyingStepId((curr) => (curr === step.stepId ? null : curr));
        }
      }
    },
    [
      forceReloadTask,
      getLiveSessionGen,
      handleUnauthorized,
      isRevalidating,
      markGuardStale,
      mutationsDisabledByGuard,
      reloadTaskDetailsAndDeliverables,
      taskActionBusy,
      token,
      verifyNotesByStep,
      verifyingStepId,
    ],
  );

  /* ── Open Clarification Upload & Submit Handlers ── */

  const handleClarificationFilePick = useCallback(
    async (clarId: string, event: ChangeEvent<HTMLInputElement>): Promise<void> => {
      const files = event.target.files ? Array.from(event.target.files) : [];
      event.target.value = '';
      if (
        files.length === 0 ||
        mutationsDisabledByGuard ||
        session?.kind !== 'human' ||
        token.trim().length === 0
      ) {
        return;
      }
      const reqGen = getLiveSessionGen();
      const uploadTaskId = resolvedTaskId;

      for (const file of files) {
        const localId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const entry: UploadedClarificationFile = {
          localId,
          filename: file.name || '补充材料',
          status: 'uploading',
          progress: 0,
          attachment: null,
          errorMessage: null,
        };
        setClarUploadsById((prev) => ({
          ...prev,
          [clarId]: [...(prev[clarId] ?? []), entry],
        }));

        try {
          const uploaded = await uploadFounderAttachmentApi(token, file, {
            taskId: uploadTaskId,
            onProgress: (pct) => {
              if (getLiveSessionGen() !== reqGen || activeTaskIdRef.current !== uploadTaskId) {
                return;
              }
              setClarUploadsById((prev) => ({
                ...prev,
                [clarId]: (prev[clarId] ?? []).map((item) =>
                  item.localId === localId ? { ...item, progress: pct } : item,
                ),
              }));
            },
          });
          if (getLiveSessionGen() !== reqGen || activeTaskIdRef.current !== uploadTaskId) {
            return;
          }
          setClarUploadsById((prev) => ({
            ...prev,
            [clarId]: (prev[clarId] ?? []).map((item) =>
              item.localId === localId
                ? { ...item, status: 'ready', progress: 100, attachment: uploaded }
                : item,
            ),
          }));
        } catch (err: unknown) {
          if (getLiveSessionGen() !== reqGen || activeTaskIdRef.current !== uploadTaskId) {
            return;
          }
          if (isUnauthorizedApiError(err)) {
            handleUnauthorized(undefined, reqGen);
            return;
          }
          if (isCompanyStoppedError(err) || isConflictCasError(err)) {
            markGuardStale(reqGen);
          }
          setClarUploadsById((prev) => ({
            ...prev,
            [clarId]: (prev[clarId] ?? []).map((item) =>
              item.localId === localId
                ? {
                    ...item,
                    status: 'error',
                    errorMessage: formatUserFacingError(err),
                  }
                : item,
            ),
          }));
        }
      }
    },
    [
      getLiveSessionGen,
      handleUnauthorized,
      markGuardStale,
      mutationsDisabledByGuard,
      resolvedTaskId,
      session?.kind,
      token,
    ],
  );

  const handleRemoveClarUpload = useCallback((clarId: string, localId: string) => {
    setClarUploadsById((prev) => ({
      ...prev,
      [clarId]: (prev[clarId] ?? []).filter((item) => item.localId !== localId),
    }));
  }, []);

  const handleAnswerClarification = useCallback(
    async (clarification: OpenClarificationDto): Promise<void> => {
      if (
        mutationsDisabledByGuard ||
        answeringClarId !== null ||
        session?.kind !== 'human' ||
        token.trim().length === 0
      ) {
        return;
      }

      const clarId = clarification.clarificationId;
      const uploads = clarUploadsById[clarId] ?? [];
      if (uploads.some((u) => u.status === 'uploading')) {
        setClarErrorById((prev) => ({
          ...prev,
          [clarId]: '仍有补充材料正在上传，请等待上传完成后再提交。',
        }));
        return;
      }

      const rawText = (clarDraftById[clarId] ?? '').trim();
      const attachmentIds = uploads
        .filter((u) => u.status === 'ready' && u.attachment !== null)
        .map((u) => u.attachment!.attachmentId);

      if (rawText.length === 0 && attachmentIds.length === 0) {
        setClarErrorById((prev) => ({
          ...prev,
          [clarId]: '请填写补充说明或先上传所需材料后再提交。',
        }));
        return;
      }

      const effectiveAnswer =
        rawText.length > 0 ? rawText : '已上传所需补充材料，请结合附件继续推进执行。';

      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setAnsweringClarId(clarId);
      setClarErrorById((prev) => {
        if (!(clarId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[clarId];
        return next;
      });

      try {
        await answerClarificationApi(
          token,
          clarId,
          {
            answerText: effectiveAnswer,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
            idempotencyKey: newIdempotencyKey(),
          },
          controller.signal,
        );
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted) {
          return;
        }
        setClarDraftById((prev) => {
          const next = { ...prev };
          delete next[clarId];
          return next;
        });
        setClarUploadsById((prev) => {
          const next = { ...prev };
          delete next[clarId];
          return next;
        });
        setTaskNotice({
          tone: 'success',
          text: `已提交对「${clarification.stepTitle}」的澄清回复，AI 将恢复继续执行。`,
        });
        await forceReloadTask(reqGen);
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isCompanyStoppedError(err)) {
          markGuardStale(reqGen);
          setClarErrorById((prev) => ({
            ...prev,
            [clarId]: '工作空间已触发紧急暂停，已刷新最新状态。',
          }));
          return;
        }
        if (isConflictCasError(err)) {
          markGuardStale(reqGen);
          setClarErrorById((prev) => ({
            ...prev,
            [clarId]: '该澄清问题状态已更新，已为你刷新最新进展。',
          }));
          await reloadTaskDetailsAndDeliverables();
          return;
        }
        // Server 403 / 404 handled strictly inline without signing out (INV-1)
        setClarErrorById((prev) => ({
          ...prev,
          [clarId]: formatUserFacingError(err),
        }));
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setAnsweringClarId((curr) => (curr === clarId ? null : curr));
        }
      }
    },
    [
      answeringClarId,
      clarDraftById,
      clarUploadsById,
      forceReloadTask,
      getLiveSessionGen,
      handleUnauthorized,
      markGuardStale,
      mutationsDisabledByGuard,
      reloadTaskDetailsAndDeliverables,
      session?.kind,
      token,
    ],
  );

  /* ── Deliverable Download & Preview Helpers ── */

  const handleDownloadMediaAttachment = useCallback(
    async (attachment: MediaAttachmentPublicDto): Promise<void> => {
      if (downloadingMediaId !== null || token.trim().length === 0) {
        return;
      }
      const reqGen = getLiveSessionGen();
      setDownloadingMediaId(attachment.attachmentId);
      try {
        const ticket = await issueMediaStreamTicketApi(token, attachment.attachmentId);
        if (getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isSafeMediaUrl(ticket.downloadUrl)) {
          triggerUrlDownload(ticket.downloadUrl, attachment.filename);
        }
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        setTaskNotice({
          tone: 'warning',
          text: formatUserFacingError(err),
        });
      } finally {
        if (getLiveSessionGen() === reqGen) {
          setDownloadingMediaId((curr) => (curr === attachment.attachmentId ? null : curr));
        }
      }
    },
    [downloadingMediaId, getLiveSessionGen, handleUnauthorized, token],
  );

  const handleDownloadDeliverable = useCallback(
    (item: DeliverableSummaryItem) => {
      if (item.attachment !== null) {
        void handleDownloadMediaAttachment(item.attachment);
        return;
      }
      if (item.textContent !== null && item.textContent.trim().length > 0) {
        downloadTextAsMarkdownFile(item.title, item.textContent, item.kind);
      }
    },
    [handleDownloadMediaAttachment],
  );

  const handleMediaBearerUnauthorized = useCallback(
    (expectedSessionGen?: number): void => {
      handleUnauthorized(undefined, expectedSessionGen);
    },
    [handleUnauthorized],
  );

  const handleOpenMediaPreviewByAttachment = useCallback(
    (attachment: MediaAttachmentPublicDto, stepId = '', stepTitle = '任务附件') => {
      const existing = deliverableSummaries.find(
        (d) => d.attachment?.attachmentId === attachment.attachmentId,
      );
      if (existing !== undefined) {
        setPreviewItem(existing);
        return;
      }
      setPreviewItem({
        id: `media:${attachment.attachmentId}`,
        title: attachment.filename,
        stepId,
        stepTitle,
        kind: mapMediaToPreviewKind(attachment),
        summary: attachment.summary,
        textContent: null,
        truncated: false,
        attachment,
        reviewStatus: 'NONE',
        planVersion: null,
        sourceCount: 0,
        updatedAt: attachment.createdAtIso,
      });
    },
    [deliverableSummaries],
  );

  const handleCopyTaskId = useCallback(() => {
    if (resolvedTaskId.length === 0 || typeof navigator === 'undefined') {
      return;
    }
    const write = navigator.clipboard?.writeText;
    if (typeof write !== 'function') {
      return;
    }
    void navigator.clipboard
      .writeText(resolvedTaskId)
      .then(() => {
        setCopiedId(true);
        window.setTimeout(() => setCopiedId(false), 1600);
      })
      .catch(() => undefined);
  }, [resolvedTaskId]);

  /* ── Dynamic Execution Timeline Stages ── */

  const timelineStages = useMemo<readonly TimelineStageItem[]>(() => {
    const activeStepsFromDeliverables = deliverables?.steps ?? [];

    if (activeStepsFromDeliverables.length > 0) {
      const firstVerifyingStepId =
        activeStepsFromDeliverables.find(
          (s) => s.status.toUpperCase() === 'VERIFYING' || s.reviewStatus === 'PENDING_REVIEW',
        )?.stepId ?? null;
      return activeStepsFromDeliverables.map((step, idx) => {
        const taskStep = taskStepsById.get(step.stepId);
        const statusDisplay = getStepStatusDisplay({
          status: step.status,
          inActivePlan: true,
          businessStatus: step.businessStatus,
        });
        const upperStatus = step.status.toUpperCase();
        const isVerifying = upperStatus === 'VERIFYING' || step.reviewStatus === 'PENDING_REVIEW';
        const isActiveRunning =
          statusDisplay.active === true || upperStatus === 'RUNNING' || upperStatus === 'ACTIVE';
        const isFailedStep =
          upperStatus === 'FAILED' || upperStatus === 'LOST' || step.reviewStatus === 'FAILED';
        const isCancelledStep = upperStatus === 'CANCELLED' || upperStatus === 'CANCELLING';
        const isBlockedOrFailed = upperStatus === 'BLOCKED' || isFailedStep;

        const executorRole = step.diagnostics?.executorRole?.trim() || null;
        const capabilityLabel = formatCapabilityDisplay(taskStep?.capabilityRef);
        const stepSources = (step.sources ?? []).filter(
          (src) => !isInternalRuntimeDiagnosticSource(src),
        );
        const inputAttachmentSources = stepSources.filter((s) => s.kind === 'attachment');
        const stepChecks = step.acceptanceChecks ?? [];
        const stepLimitations = sanitizeLimitationsForUser(step.limitations);
        const stepMedia = step.mediaDeliverables ?? [];
        const hasDeliverableText =
          step.deliverableText !== null && step.deliverableText.trim().length > 0;
        const hasAnyOutput = hasDeliverableText || stepMedia.length > 0;
        const failureReasonFromNotes = isFailedStep
          ? sanitizeNarrativeText(step.verificationNotes)
          : null;
        const sanitizedBlocker =
          failureReasonFromNotes ??
          sanitizeBlockedReasonForUser(
            step.blockedNextAction ?? taskStep?.blockedReason ?? null,
          );

        const metaParts: string[] = [];
        if (isFailedStep) {
          if (step.verificationVerdict === 'FAIL' && step.verifiedAtIso) {
            metaParts.push(`失败于 ${formatRelativeTime(step.verifiedAtIso)}`);
          } else if (step.submittedAtIso) {
            metaParts.push(`记录于 ${formatRelativeTime(step.submittedAtIso)}`);
          }
        } else if (isCancelledStep && !hasDeliverableText) {
          if (step.submittedAtIso) {
            metaParts.push(`记录于 ${formatRelativeTime(step.submittedAtIso)}`);
          }
        } else if (step.submittedAtIso) {
          metaParts.push(`交付于 ${formatRelativeTime(step.submittedAtIso)}`);
        }
        if (step.planVersion !== undefined && step.planVersion > 1) {
          metaParts.push(`方案 v${step.planVersion}`);
        }
        if (step.actualCostUsdFormatted) {
          metaParts.push(`费用 ${formatFriendlyUsd(step.actualCostUsdFormatted)}`);
        }

        const stepNotes = verifyNotesByStep[step.stepId] ?? '';
        const stepVerifyNotice = verifyNoticeByStep[step.stepId];
        const hasResultId = step.resultId !== null && step.resultId.trim().length > 0;
        const verifyButtonsDisabled =
          !hasResultId ||
          isRevalidating ||
          mutationsDisabledByGuard ||
          verifyingStepId !== null ||
          taskActionBusy;
        const isThisStepVerifying = verifyingStepId === step.stepId;
        const retryUnavailable = step.retriesExhausted && !step.canRetry;

        const textDeliverableItem = deliverableSummaries.find((d) => d.id === `text:${step.stepId}`);
        const stageSummary =
          isFailedStep &&
          failureReasonFromNotes !== null &&
          (step.summary === null || step.summary.includes('等待复核判定'))
            ? null
            : step.summary;

        return {
          id: step.stepId,
          index: idx + 1,
          title: step.title,
          statusLabel: statusDisplay.userLabel,
          statusTone: statusDisplay.tone,
          active: statusDisplay.active === true,
          ...(step.stepId === firstVerifyingStepId ? { itemRef: firstVerifyingStepRef } : {}),
          assigneeName: executorRole ?? (upperStatus === 'DRAFT' || upperStatus === 'READY' ? null : 'AI 执行专员'),
          assigneeRole: executorRole !== null ? 'AI 专员' : null,
          summary: stageSummary,
          metaText: metaParts.length > 0 ? metaParts.join(' · ') : null,
          blockedReason: sanitizedBlocker,
          defaultExpanded:
            isVerifying ||
            isActiveRunning ||
            isBlockedOrFailed ||
            activeStepsFromDeliverables.length === 1,
          actions: (
            <>
              {textDeliverableItem !== undefined && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setPreviewItem(textDeliverableItem)}
                >
                  预览成果
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  navigate({
                    space: 'workspace',
                    page: 'conversations',
                    taskId: resolvedTaskId,
                    draftGoal: `关于步骤「${step.title}」的修改意见：`,
                  })
                }
              >
                提出修改意见
              </Button>
            </>
          ),
          expandableContent: (
            <div className="td-stage-details">
              {/* Role & Tool Usage Summary */}
              {(executorRole !== null || capabilityLabel !== null || stepSources.length > 0) && (
                <div className="td-stage-role-row">
                  <AgentAvatar
                    name={executorRole ?? 'AI 执行专员'}
                    role="执行角色"
                    size="sm"
                  />
                  <span>
                    负责角色：<strong>{executorRole ?? 'AI 执行专员'}</strong>
                  </span>
                  {capabilityLabel !== null && (
                    <Badge tone="info" size="sm">
                      使用工具：{capabilityLabel}
                    </Badge>
                  )}
                  {stepSources.length > 0 && (
                    <Badge tone="neutral" size="sm">
                      参考来源 {stepSources.length} 项
                    </Badge>
                  )}
                </div>
              )}

              {/* Referenced Input Materials */}
              {inputAttachmentSources.length > 0 && (
                <div className="td-stage-block">
                  <span className="td-section-kicker">
                    本阶段输入材料（{inputAttachmentSources.length}）
                  </span>
                  <div className="td-sources-list">
                    {inputAttachmentSources.map((src, sIdx) => (
                      <div key={`${step.stepId}-in-${src.id}-${sIdx}`} className="td-source-item">
                        <div className="td-source-head">
                          <Badge tone="info" size="sm">
                            输入材料
                          </Badge>
                          <span className="td-source-title">{src.title}</span>
                        </div>
                        {src.excerptSummary && src.excerptSummary.trim().length > 0 && (
                          <span className="td-source-excerpt">{src.excerptSummary}</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Deliverable Text Output */}
              <div className="td-stage-block">
                <div className="td-stage-output-head">
                  <span className="td-section-kicker">成果输出</span>
                  {hasDeliverableText && (
                    <div className="td-actions-group">
                      {textDeliverableItem !== undefined && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setPreviewItem(textDeliverableItem)}
                        >
                          大窗预览
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          downloadTextAsMarkdownFile(
                            step.title,
                            step.deliverableText!,
                            detectTextDeliverableKind(step.deliverableText!, step.title),
                          )
                        }
                      >
                        下载文档
                      </Button>
                    </div>
                  )}
                </div>

                {hasDeliverableText ? (
                  <>
                    <div className="td-prose-container">
                      <MarkdownView content={step.deliverableText!} />
                    </div>
                    {step.deliverableTruncated && (
                      <p className="td-muted-note">
                        内容较长，以上已展示核心片段，可通过「大窗预览」或「下载文档」审阅。
                      </p>
                    )}
                  </>
                ) : step.deliverableUnavailableReason !== null &&
                  !(stepMedia.length > 0 && step.deliverableUnavailableReason === 'no_artifact') ? (
                  <p className="td-muted-note">
                    {formatUnavailableDeliverableMessage(step.deliverableUnavailableReason)}
                  </p>
                ) : !hasAnyOutput ? (
                  <p className="td-muted-note">
                    {isFailedStep
                      ? '该阶段执行失败，暂未产出正文成果；可点击「提出修改意见」或「进入 AI 对话协作」调整方案或重新发起。'
                      : '该阶段暂未产出正文成果，完成后将自动展示在这里。'}
                  </p>
                ) : null}

                {stepMedia.length > 0 && (
                  <div className="td-media-grid">
                    {stepMedia.map((att) => (
                      <TaskMediaCard
                        key={att.attachmentId}
                        attachment={att}
                        token={token}
                        sessionGen={sessionGen}
                        getLiveSessionGen={getLiveSessionGen}
                        onBearerUnauthorized={handleMediaBearerUnauthorized}
                        onOpenDrawerPreview={(media) =>
                          handleOpenMediaPreviewByAttachment(media, step.stepId, step.title)
                        }
                      />
                    ))}
                  </div>
                )}
              </div>

              {/* Sources & Citations */}
              {stepSources.length > 0 && (
                <div className="td-stage-block">
                  <span className="td-section-kicker">引用来源（{stepSources.length}）</span>
                  <div className="td-sources-list">
                    {stepSources.map((source, sIdx) => {
                      const badge = mapSourceKind(source.kind);
                      return (
                        <div
                          key={`${step.stepId}-src-${source.id}-${sIdx}`}
                          className="td-source-item"
                        >
                          <div className="td-source-head">
                            <Badge tone={badge.tone} size="sm">
                              {badge.label}
                            </Badge>
                            <span className="td-source-title">{source.title}</span>
                            {source.version !== undefined && source.version !== null && (
                              <span className="td-source-meta">v{source.version}</span>
                            )}
                            {source.timestampIso && (
                              <span className="td-source-meta">
                                {formatRelativeTime(source.timestampIso)}
                              </span>
                            )}
                          </div>
                          {source.excerptSummary && source.excerptSummary.trim().length > 0 && (
                            <span className="td-source-excerpt">{source.excerptSummary}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Acceptance Checks */}
              {stepChecks.length > 0 && (
                <div className="td-stage-block">
                  <span className="td-section-kicker">验收检查项（{stepChecks.length}）</span>
                  <div className="td-checks-list">
                    {stepChecks.map((check, cIdx) => {
                      const mapped = mapAcceptanceCheckStatus(check.status);
                      return (
                        <div key={`${step.stepId}-chk-${cIdx}`} className="td-check-item">
                          <div className="td-check-top">
                            <Badge tone={mapped.tone} size="sm" dot>
                              {mapped.label}
                            </Badge>
                            <span className="td-check-criterion">{check.criterion}</span>
                          </div>
                          {check.detail.trim().length > 0 && (
                            <span className="td-check-detail">{check.detail}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Sanitized Limitations (internal routing/policy terms filtered out) */}
              {stepLimitations.length > 0 && (
                <div className="td-stage-block">
                  <span className="td-section-kicker">受限说明与注意事项</span>
                  <ul className="td-limitations-list">
                    {stepLimitations.map((item, lIdx) => (
                      <li key={`${step.stepId}-lim-${lIdx}`}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Prior verification notes (omit redundant duplicate when already surfaced as failed step blocker) */}
              {step.verificationNotes &&
                step.verificationNotes.trim().length > 0 &&
                !(isFailedStep && failureReasonFromNotes !== null) && (
                  <div className="td-stage-block">
                    <span className="td-section-kicker">历史验收备注</span>
                    <div className="td-source-item">
                      <span className="td-source-excerpt">{step.verificationNotes}</span>
                    </div>
                  </div>
                )}

              {/* Step Verification Notice (success / conflict / error) */}
              {stepVerifyNotice !== undefined && (
                <div
                  className={`tasks-notice tasks-notice--${stepVerifyNotice.tone}`}
                  role={stepVerifyNotice.tone === 'danger' ? 'alert' : 'status'}
                >
                  <span>{stepVerifyNotice.text}</span>
                </div>
              )}

              {/* Inline Step Verification Panel (INV-3) */}
              {isVerifying && (
                <div className="td-verify-panel" aria-label={`步骤「${step.title}」成果验收`}>
                  <div className="td-verify-head">
                    <span className="td-verify-title">成果验收决定</span>
                    <Badge tone="warning" size="sm" dot>
                      等待人工验收
                    </Badge>
                  </div>

                  {!hasResultId && (
                    <p className="td-muted-note" role="status">
                      正在等待服务端同步本次产出标识，获取完成后方可提交验收决定。
                    </p>
                  )}

                  {isRevalidating && (
                    <p className="td-muted-note" role="status">
                      正在校验最新成果与验收凭据，完成后即可提交验收决定…
                    </p>
                  )}

                  <Textarea
                    label="验收说明或修改意见（选填）"
                    rows={3}
                    value={stepNotes}
                    disabled={verifyButtonsDisabled}
                    placeholder="可补充验收通过备注，或明确指出需要 AI 调整的内容要点与修改方向…"
                    onChange={(event) => {
                      const val = event.target.value;
                      setVerifyNotesByStep((prev) => ({
                        ...prev,
                        [step.stepId]: val,
                      }));
                    }}
                  />

                  <div className="td-verify-actions">
                    <Button
                      variant="success"
                      size="sm"
                      loading={isThisStepVerifying}
                      disabled={verifyButtonsDisabled}
                      onClick={() => void handleVerifyStep(step, 'PASS')}
                    >
                      验收通过
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={verifyButtonsDisabled || retryUnavailable}
                      onClick={() => void handleVerifyStep(step, 'RETRY')}
                    >
                      要求修改并重试
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={verifyButtonsDisabled}
                      onClick={() => {
                        if (step.resultId !== null && step.resultId.trim().length > 0) {
                          setRejectConfirm({
                            stepId: step.stepId,
                            stepTitle: step.title,
                            resultId: step.resultId,
                          });
                        }
                      }}
                    >
                      驳回
                    </Button>
                  </div>

                  {retryUnavailable && (
                    <p className="td-muted-note">
                      该步骤已达到自动重试次数上限，可选择「验收通过」、「驳回」或进入 AI 对话重新调整计划。
                    </p>
                  )}
                </div>
              )}
            </div>
          ),
        };
      });
    }

    // Fallback when TaskDetailDto/overview TaskDto is available before deliverables finish loading
    const fallbackActiveSteps = (task?.steps ?? []).filter((s) => s.inActivePlan !== false);
    const firstFallbackVerifyingStepId =
      fallbackActiveSteps.find((s) => s.status.toUpperCase() === 'VERIFYING')?.stepId ?? null;
    return fallbackActiveSteps.map((step, idx) => {
      const statusDisplay = getStepStatusDisplay({
        status: step.status,
        inActivePlan: true,
      });
      const capabilityLabel = formatCapabilityDisplay(step.capabilityRef);
      const sanitizedBlocker = sanitizeBlockedReasonForUser(step.blockedReason);
      const isFallbackVerifying = step.status.toUpperCase() === 'VERIFYING';
      return {
        id: step.stepId,
        index: idx + 1,
        title: step.title,
        statusLabel: statusDisplay.userLabel,
        statusTone: statusDisplay.tone,
        active: statusDisplay.active === true,
        ...(step.stepId === firstFallbackVerifyingStepId
          ? { itemRef: firstVerifyingStepRef }
          : {}),
        assigneeName:
          step.status.toUpperCase() === 'DRAFT' || step.status.toUpperCase() === 'READY'
            ? null
            : 'AI 执行专员',
        assigneeRole: capabilityLabel,
        summary: isFallbackVerifying ? '正在同步本阶段成果详情与验收凭据，加载完成后可提交验收决定…' : null,
        blockedReason: sanitizedBlocker,
        actions: (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              navigate({
                space: 'workspace',
                page: 'conversations',
                taskId: resolvedTaskId,
                draftGoal: `关于步骤「${step.title}」的修改意见：`,
              })
            }
          >
            提出修改意见
          </Button>
        ),
      };
    });
  }, [
    deliverableSummaries,
    deliverables?.steps,
    getLiveSessionGen,
    handleMediaBearerUnauthorized,
    handleOpenMediaPreviewByAttachment,
    handleVerifyStep,
    isRevalidating,
    mutationsDisabledByGuard,
    navigate,
    resolvedTaskId,
    sessionGen,
    task?.steps,
    taskActionBusy,
    taskStepsById,
    token,
    verifyNotesByStep,
    verifyNoticeByStep,
    verifyingStepId,
  ]);

  /* ── Render Missing / Forbidden / Loading States ── */

  if (resolvedTaskId.length === 0) {
    return (
      <div className="task-detail-page">
        <EmptyState
          title="未指定任务标识"
          description="请从「我的任务」列表中选择一项任务，或通过任务 ID 打开详情。"
          action={
            <Button
              variant="primary"
              onClick={() => navigate({ space: 'workspace', page: 'tasks' })}
            >
              返回我的任务
            </Button>
          }
        />
      </div>
    );
  }

  // Strictly honor live task-scoped 403/404 revocation (never show stale overview fallback!)
  if (resourceError?.forbiddenOrNotFound === true) {
    return (
      <div className="task-detail-page">
        <div className="td-topbar">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigate({ space: 'workspace', page: 'tasks' })}
          >
            ← 返回我的任务
          </Button>
        </div>
        <ErrorState
          title="无法访问该任务"
          message={
            resourceError.status === 403 || resourceError.code === 'FORBIDDEN'
              ? '当前账号无权查看该任务的详情或交付成果。'
              : '未找到对应任务，可能已被移除、任务 ID 有误，或当前账号无查看权限。'
          }
          onRetry={() => void handleManualRefresh()}
          retryLabel="重新检查"
        />
      </div>
    );
  }

  if (task === null && deliverables === null) {
    if ((coreForbidden || resourceError !== null) && (!isRevalidating || hasLoadedOnce)) {
      return (
        <div className="task-detail-page">
          <div className="td-topbar">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate({ space: 'workspace', page: 'tasks' })}
            >
              ← 返回我的任务
            </Button>
          </div>
          <ErrorState
            title="任务详情加载失败"
            message={
              resourceError?.message ??
              '当前账号暂无法读取该任务信息，请检查权限或网络连接后重试。'
            }
            onRetry={() => void handleManualRefresh()}
          />
        </div>
      );
    }

    return (
      <div className="task-detail-page">
        <div className="td-topbar">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigate({ space: 'workspace', page: 'tasks' })}
          >
            ← 返回我的任务
          </Button>
        </div>
        <LoadingState label="正在加载任务详情与执行时间线…" rows={5} />
      </div>
    );
  }

  const sanitizedPausedReason = sanitizeBlockedReasonForUser(
    deliverables?.pausedReason ?? task?.pausedReason ?? null,
  );
  const sanitizedBlockedReason = sanitizeBlockedReasonForUser(
    deliverables?.blockedReason ?? task?.blockedReason ?? null,
  );
  const sanitizedWaitingReason = sanitizeNarrativeText(deliverables?.waitingReason ?? null);
  const statusNarrative = deliverables?.statusNarrative ?? null;

  const failedStepFailureDetails: string[] = [];
  const seenFailureDetails = new Set<string>();
  for (const step of deliverables?.steps ?? []) {
    const upper = step.status.toUpperCase();
    const isFailedOrBlocked =
      upper === 'FAILED' ||
      upper === 'LOST' ||
      upper === 'BLOCKED' ||
      step.reviewStatus === 'FAILED';
    if (!isFailedOrBlocked) {
      continue;
    }
    const taskStep = taskStepsById.get(step.stepId);
    const concreteReason =
      (upper === 'FAILED' || upper === 'LOST' || step.reviewStatus === 'FAILED'
        ? sanitizeNarrativeText(step.verificationNotes)
        : null) ??
      sanitizeBlockedReasonForUser(step.blockedNextAction ?? taskStep?.blockedReason ?? null);
    if (concreteReason !== null && !seenFailureDetails.has(concreteReason)) {
      seenFailureDetails.add(concreteReason);
      failedStepFailureDetails.push(
        step.title.trim().length > 0 ? `${step.title}：${concreteReason}` : concreteReason,
      );
    }
  }
  const hasFailedStepsFlag =
    deliverables?.hasFailedSteps === true ||
    effectiveStatus === 'FAILED' ||
    failedStepFailureDetails.length > 0;
  const effectiveNarrativeBlocked =
    failedStepFailureDetails.length > 0
      ? failedStepFailureDetails.join('；')
      : sanitizeBlockedReasonForUser(statusNarrative?.blockedSummary ?? null);
  const rawNarrativeNext = sanitizeNarrativeText(statusNarrative?.nextSummary ?? null);
  const effectiveNarrativeNext =
    hasFailedStepsFlag && (rawNarrativeNext === null || rawNarrativeNext.includes('左侧对话台'))
      ? '可点击「进入 AI 对话协作」或步骤上的「提出修改意见」调整方案或重新发起。'
      : (rawNarrativeNext ?? '系统正在自动协调推进');

  return (
    <div className="task-detail-page">
      {/* Top Navigation Bar */}
      <div className="td-topbar">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => navigate({ space: 'workspace', page: 'tasks' })}
        >
          ← 返回我的任务
        </Button>

        <div className="td-topbar-right">
          <Button
            variant="secondary"
            size="sm"
            loading={manualRefreshing || isRevalidating}
            disabled={manualRefreshing || isRevalidating}
            onClick={() => void handleManualRefresh()}
          >
            刷新进度
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() =>
              navigate({
                space: 'workspace',
                page: 'conversations',
                taskId: resolvedTaskId,
              })
            }
          >
            进入 AI 对话协作
          </Button>
        </div>
      </div>

      {/* Kill-Switch / Guard Stale Notice (INV-4) */}
      {guardState === 'stopped' ? (
        <div className="tasks-notice tasks-notice--danger" role="alert">
          <div className="tasks-notice-body">
            <span className="tasks-notice-title">工作空间已触发紧急暂停</span>
            <span>
              当前仅支持只读查看任务详情与已有成果，所有启动、暂停、验收与补充回复操作已自动锁定，待恢复运行后可用。
            </span>
          </div>
        </div>
      ) : guardState === 'error' ? (
        <div className="tasks-notice tasks-notice--warning" role="alert">
          <div className="tasks-notice-body">
            <span className="tasks-notice-title">工作空间状态同步异常</span>
            <span>为保障安全，变更类操作已暂时禁用，请刷新同步最新状态。</span>
          </div>
          <div className="tasks-notice-actions">
            <Button variant="secondary" size="sm" onClick={() => void handleManualRefresh()}>
              立即同步
            </Button>
          </div>
        </div>
      ) : guardStale || guardState === 'loading' ? (
        <div className="tasks-notice tasks-notice--info" role="status">
          <span>正在同步工作空间最新安全状态，同步完成前变更操作暂不可用…</span>
        </div>
      ) : null}

      {/* Non-fatal resource warning if partial refresh failed */}
      {resourceError !== null && !resourceError.forbiddenOrNotFound && (
        <ErrorState
          compact
          title="部分数据同步失败"
          message={resourceError.message}
          onRetry={() => void handleManualRefresh()}
        />
      )}

      {/* Operation feedback banner */}
      {taskNotice !== null && (
        <div
          className={`tasks-notice tasks-notice--${taskNotice.tone}`}
          role={taskNotice.tone === 'danger' ? 'alert' : 'status'}
        >
          <span>{taskNotice.text}</span>
          <Button variant="ghost" size="sm" onClick={() => setTaskNotice(null)}>
            关闭
          </Button>
        </div>
      )}

      {/* ── Top: 任务概况 Card ── */}
      <section className="td-card" aria-label="任务概况">
        <div className="td-overview-head">
          <div className="td-title-block">
            <div className="td-title-row">
              <h1 className="td-title">{effectiveTitle}</h1>
              {effectivePlanVersion > 1 && (
                <Badge tone="info" size="sm">
                  方案 v{effectivePlanVersion}
                </Badge>
              )}
              {!isInOverview && (
                <Badge tone="neutral" size="sm">
                  直达查看
                </Badge>
              )}
            </div>

            <div className="td-id-row">
              <span className="td-mono-chip" title={resolvedTaskId}>
                任务编号 #{resolvedTaskId.slice(0, 8).toUpperCase()}
              </span>
              <Button variant="ghost" size="sm" onClick={handleCopyTaskId}>
                {copiedId ? '已复制' : '复制 ID'}
              </Button>
            </div>
          </div>

          <div className="td-status-cluster">
            <StatusIndicator
              label={taskStatusDisplay.userLabel}
              tone={taskStatusDisplay.tone}
              pulse={taskStatusDisplay.active === true}
              {...(taskStatusDisplay.nextActionHint !== undefined
                ? { subtitle: taskStatusDisplay.nextActionHint }
                : {})}
            />
          </div>
        </div>

        {/* Pending approval banner for this task */}
        {taskPendingApprovals.length > 0 && (
          <div className="tasks-notice tasks-notice--warning" role="status">
            <div className="tasks-notice-body">
              <span className="tasks-notice-title">
                本任务有 {taskPendingApprovals.length} 项外部操作正在等待人工审批
              </span>
              <span>请在「待我审批」中核对完整业务条款后再决定是否授权执行。</span>
            </div>
            <div className="tasks-notice-actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() =>
                  navigate({ space: 'workspace', page: 'approvals', tab: 'actions' })
                }
              >
                前往待我审批
              </Button>
            </div>
          </div>
        )}

        {/* User Goal */}
        {effectiveGoal.trim().length > 0 && (
          <div className="td-goal-box">
            <span className="td-section-kicker">核心目标</span>
            <p className="td-goal-text">{effectiveGoal}</p>
          </div>
        )}

        {/* Real Step Progress Bar (ONLY when active steps exist) */}
        {progress.totalActiveSteps > 0 && progress.percent !== null && (
          <Progress
            value={progress.percent}
            label={progress.verifyingSteps > 0 ? '验收进度' : '执行进度'}
            detail={
              progress.verifyingSteps > 0
                ? `已验收通过 ${progress.completedSteps} / ${progress.totalActiveSteps} 个执行阶段 · ${progress.verifyingSteps} 个已产出待验收`
                : `已完成 ${progress.completedSteps} / ${progress.totalActiveSteps} 个执行阶段`
            }
            tone={taskStatusDisplay.tone}
            size="md"
          />
        )}

        {/* Key Metadata Grid */}
        <div className="td-meta-grid">
          <div className="td-meta-item">
            <span className="td-meta-label">创建时间</span>
            <span className="td-meta-value">{formatDateTime(task?.createdAt)}</span>
          </div>

          <div className="td-meta-item">
            <span className="td-meta-label">最近更新</span>
            <span className="td-meta-value">{formatDateTime(task?.updatedAt)}</span>
            {task?.updatedAt && (
              <span className="td-meta-sub">{formatRelativeTime(task.updatedAt)}</span>
            )}
          </div>

          <div className="td-meta-item">
            <span className="td-meta-label">实际费用</span>
            <span className="td-meta-value">
              {formatFriendlyUsd(deliverables?.actualCostUsdFormatted)}
            </span>
            {linkedEnvelopeFreeText !== null && (
              <span className="td-meta-sub">关联预算余额：{linkedEnvelopeFreeText}</span>
            )}
          </div>

          <div className="td-meta-item">
            <span className="td-meta-label">
              {task?.completedAt ? '完成时间' : '优先级'}
            </span>
            <span className="td-meta-value">
              {task?.completedAt
                ? formatDateTime(task.completedAt)
                : task !== null
                  ? formatPriorityLabel(task.priority)
                  : '—'}
            </span>
          </div>
        </div>

        {/* Acceptance Criteria */}
        {effectiveCriteria.length > 0 && (
          <div className="td-stage-block">
            <span className="td-section-kicker">验收标准（{effectiveCriteria.length}）</span>
            <ul className="td-criteria-list">
              {effectiveCriteria.map((criterion, idx) => (
                <li key={`ac-${idx}`} className="td-criteria-item">
                  <span className="td-criteria-bullet" aria-hidden="true">
                    {idx + 1}
                  </span>
                  <span>{criterion}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Task Control Actions */}
        <div className="td-actions-bar">
          <div className="td-actions-group">
            {canStartTask && (
              <Button
                variant="primary"
                size="md"
                loading={taskActionBusy}
                disabled={mutationsDisabledByGuard || verifyingStepId !== null}
                onClick={() => void handleTaskTransition('READY')}
              >
                开始执行
              </Button>
            )}

            {canPauseTask && (
              <Button
                variant="secondary"
                size="md"
                loading={taskActionBusy}
                disabled={mutationsDisabledByGuard || verifyingStepId !== null}
                onClick={() => void handlePauseOrResume('pause')}
              >
                暂停执行
              </Button>
            )}

            {canResumeTask && (
              <Button
                variant="primary"
                size="md"
                loading={taskActionBusy}
                disabled={mutationsDisabledByGuard || verifyingStepId !== null}
                onClick={() => void handlePauseOrResume('resume')}
              >
                恢复执行
              </Button>
            )}

            {hasPendingReviewDeliverable && (
              <Button
                variant="primary"
                size="md"
                onClick={() => {
                  (firstVerifyingStepRef.current ?? timelineSectionRef.current)?.scrollIntoView({
                    behavior: 'smooth',
                    block: 'start',
                  });
                }}
              >
                核对待验收成果
              </Button>
            )}

            {canCompleteTask && (
              <Button
                variant="success"
                size="md"
                loading={taskActionBusy}
                disabled={mutationsDisabledByGuard || verifyingStepId !== null}
                onClick={() => void handleTaskTransition('COMPLETED')}
              >
                确认结案
              </Button>
            )}

            {canCancelTask && (
              <Button
                variant="danger"
                size="md"
                disabled={mutationsDisabledByGuard || taskActionBusy || verifyingStepId !== null}
                onClick={() => setCancelDialogOpen(true)}
              >
                取消任务
              </Button>
            )}
          </div>

          <div className="td-actions-group">
            <Button
              variant="secondary"
              size="md"
              onClick={() =>
                navigate({
                  space: 'workspace',
                  page: 'conversations',
                  taskId: resolvedTaskId,
                })
              }
            >
              进入 AI 对话协作
            </Button>
          </div>
        </div>

        {/* Factual Cancellation Receipt */}
        {cancelReceipt !== null && (
          <div className="td-receipt" role="status" aria-label="任务取消回执">
            <h2 className="td-receipt-title">任务取消回执（实际执行记录）</h2>
            <div className="td-receipt-grid">
              <div className="td-receipt-row">
                <strong>已中止步骤：</strong>
                <span>
                  {(cancelReceipt.cancelledStepKeys?.length ?? 0) > 0
                    ? cancelReceipt.cancelledStepKeys!
                        .map((k) => resolveStepDisplayName(k))
                        .join('、')
                    : '无'}
                </span>
              </div>
              <div className="td-receipt-row">
                <strong>已完成并保留的步骤：</strong>
                <span>
                  {(cancelReceipt.alreadyCompletedStepKeys?.length ?? 0) > 0
                    ? cancelReceipt.alreadyCompletedStepKeys!
                        .map((k) => resolveStepDisplayName(k))
                        .join('、')
                    : '无'}
                </span>
              </div>
              {mergeCancelExternalActions(cancelReceipt).length > 0 && (
                <div className="td-receipt-warn">
                  <strong>已确认执行的外部操作（未自动撤销）：</strong>
                  <ul>
                    {mergeCancelExternalActions(cancelReceipt).map((label, idx) => (
                      <li key={`ext-committed-${idx}`}>{label}</li>
                    ))}
                  </ul>
                </div>
              )}
              {(cancelReceipt.unresolvedExternalActions?.length ?? 0) > 0 && (
                <div className="td-receipt-warn">
                  <strong>状态待核实的外部操作：</strong>
                  <ul>
                    {cancelReceipt.unresolvedExternalActions!.map((item, idx) => (
                      <li key={`ext-unresolved-${idx}`}>
                        {formatCancelExternalActionItem(item)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {(cancelReceipt.invalidatedApprovalIds?.length ?? 0) > 0 && (
                <div className="td-receipt-row">
                  <strong>已自动作废的待审批项：</strong>
                  <span>{cancelReceipt.invalidatedApprovalIds!.length} 项</span>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* ── Status Narrative, Sanitized Explanations & Open Clarifications ── */}
      {(statusNarrative !== null ||
        sanitizedBlockedReason !== null ||
        (effectivePaused && sanitizedPausedReason !== null) ||
        sanitizedWaitingReason !== null ||
        openClarifications.length > 0 ||
        inputAttachments.length > 0) && (
        <section className="td-card" aria-label="状态说明与待补充信息">
          <div className="td-section-header">
            <h2 className="td-section-title">实时进展说明与协作事项</h2>
          </div>

          {effectivePaused && sanitizedPausedReason !== null && (
            <div className="tasks-notice tasks-notice--warning" role="status">
              <span>已暂停说明：{sanitizedPausedReason}</span>
            </div>
          )}

          {sanitizedBlockedReason !== null && (
            <div className="tasks-notice tasks-notice--danger" role="alert">
              <span>当前卡点：{sanitizedBlockedReason}</span>
            </div>
          )}

          {sanitizedWaitingReason !== null && (
            <div className="tasks-notice tasks-notice--info" role="status">
              <span>{sanitizedWaitingReason}</span>
            </div>
          )}

          {statusNarrative !== null && (
            <div className="td-narrative-grid" aria-label="任务进展摘要">
              <div className="td-narrative-item">
                <span className="td-narrative-label">已完成</span>
                <span className="td-narrative-text">
                  {sanitizeNarrativeText(statusNarrative.completedSummary) ?? '暂无已完成内容'}
                </span>
              </div>

              <div
                className={`td-narrative-item${
                  effectiveNarrativeBlocked !== null ? ' td-narrative-item--blocked' : ''
                }`}
              >
                <span className="td-narrative-label">当前卡点</span>
                <span className="td-narrative-text">
                  {effectiveNarrativeBlocked ?? '暂无卡点'}
                </span>
              </div>

              <div className="td-narrative-item">
                <span className="td-narrative-label">下一步</span>
                <span className="td-narrative-text">{effectiveNarrativeNext}</span>
              </div>
            </div>
          )}

          {/* Open Clarifications */}
          {openClarifications.length > 0 && (
            <div className="td-clarifications-stack" aria-label="待澄清问题">
              {openClarifications.map((clar) => {
                const clarId = clar.clarificationId;
                const draftVal = clarDraftById[clarId] ?? '';
                const clarErr = clarErrorById[clarId];
                const uploads = clarUploadsById[clarId] ?? [];
                const isSubmitting = answeringClarId === clarId;
                const isUploading = uploads.some((u) => u.status === 'uploading');
                const isHuman = session?.kind === 'human';
                const clarDisabled =
                  mutationsDisabledByGuard || answeringClarId !== null || isUploading;

                return (
                  <article key={clarId} className="td-clarification-card">
                    <div className="td-clarification-head">
                      <div className="td-clarification-head-left">
                        <Badge tone="warning" size="sm" dot>
                          等待你补充信息
                        </Badge>
                        <span className="td-clarification-step">{clar.stepTitle}</span>
                        {clar.planVersion > 1 && (
                          <Badge tone="neutral" size="sm">
                            方案 v{clar.planVersion}
                          </Badge>
                        )}
                      </div>
                      {clar.createdAtIso && (
                        <span className="td-section-meta">
                          {formatRelativeTime(clar.createdAtIso)}
                        </span>
                      )}
                    </div>

                    <div className="td-clarification-question">{clar.question}</div>

                    <div className="td-clarification-meta">
                      {clar.rationale.trim().length > 0 && (
                        <div>
                          <strong>原因说明：</strong>
                          <span>{clar.rationale}</span>
                        </div>
                      )}
                      {clar.requiredMaterials.length > 0 && (
                        <div>
                          <strong>建议补充材料：</strong>
                          <span>{clar.requiredMaterials.join('、')}</span>
                        </div>
                      )}
                      {clar.resumeHint.trim().length > 0 && (
                        <div>
                          <strong>补充后将如何继续：</strong>
                          <span>{clar.resumeHint}</span>
                        </div>
                      )}
                    </div>

                    {clar.options.length > 0 && (
                      <div className="td-stage-block">
                        <span className="td-section-kicker">
                          {isHuman ? '快捷选项（点击填入回复）：' : '可选参考方向：'}
                        </span>
                        <div className="td-clarification-chips">
                          {clar.options.map((opt, optIdx) =>
                            isHuman ? (
                              <button
                                key={`${clarId}-opt-${optIdx}`}
                                type="button"
                                className="td-option-chip"
                                disabled={clarDisabled}
                                onClick={() => {
                                  setClarDraftById((prev) => ({
                                    ...prev,
                                    [clarId]: mergeClarificationOptionDraft(
                                      prev[clarId],
                                      opt,
                                      clar.options,
                                    ),
                                  }));
                                }}
                              >
                                {opt}
                              </button>
                            ) : (
                              <span
                                key={`${clarId}-opt-${optIdx}`}
                                className="td-option-chip td-option-chip--readonly"
                              >
                                {opt}
                              </span>
                            ),
                          )}
                        </div>
                      </div>
                    )}

                    {isHuman ? (
                      <div className="td-clarification-form">
                        <Textarea
                          label="你的补充说明或决策"
                          rows={3}
                          value={draftVal}
                          disabled={clarDisabled}
                          placeholder="请输入你的明确要求、业务偏好或补充数据，提交后 AI 将自动继续执行…"
                          onChange={(event) => {
                            const val = event.target.value;
                            setClarDraftById((prev) => ({
                              ...prev,
                              [clarId]: val,
                            }));
                            if (clarErr !== undefined) {
                              setClarErrorById((prev) => {
                                const next = { ...prev };
                                delete next[clarId];
                                return next;
                              });
                            }
                          }}
                        />

                        {/* Hidden file picker for optional clarification attachment upload */}
                        <input
                          ref={(node) => {
                            if (node !== null) {
                              fileInputMapRef.current.set(clarId, node);
                            } else {
                              fileInputMapRef.current.delete(clarId);
                            }
                          }}
                          type="file"
                          multiple
                          className="td-file-input-hidden"
                          aria-label="上传澄清附件"
                          aria-hidden="true"
                          tabIndex={-1}
                          onChange={(e) => void handleClarificationFilePick(clarId, e)}
                        />

                        {uploads.length > 0 && (
                          <div className="td-upload-list">
                            {uploads.map((item) => (
                              <span key={item.localId} className="td-upload-chip">
                                <span className="td-upload-name" title={item.filename}>
                                  {item.filename}
                                </span>
                                {item.status === 'uploading' && (
                                  <Badge tone="info" size="sm">
                                    {item.progress}%
                                  </Badge>
                                )}
                                {item.status === 'ready' && (
                                  <Badge tone="success" size="sm">
                                    已上传
                                  </Badge>
                                )}
                                {item.status === 'error' && (
                                  <Badge tone="danger" size="sm">
                                    失败
                                  </Badge>
                                )}
                                <button
                                  type="button"
                                  className="td-upload-remove"
                                  aria-label={`移除附件 ${item.filename}`}
                                  disabled={isSubmitting}
                                  onClick={() => handleRemoveClarUpload(clarId, item.localId)}
                                >
                                  ×
                                </button>
                              </span>
                            ))}
                          </div>
                        )}

                        {uploads
                          .filter((u) => u.status === 'error' && u.errorMessage !== null)
                          .map((u) => (
                            <p key={`${u.localId}-err`} className="ds-field-error" role="alert">
                              {u.filename}：{u.errorMessage}
                            </p>
                          ))}

                        {clarErr !== undefined && (
                          <ErrorState compact title="提交未完成" message={clarErr} />
                        )}

                        <div className="td-actions-group">
                          <Button
                            variant="primary"
                            size="sm"
                            loading={isSubmitting}
                            disabled={clarDisabled}
                            onClick={() => void handleAnswerClarification(clar)}
                          >
                            提交回答并继续执行
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={clarDisabled}
                            onClick={() => fileInputMapRef.current.get(clarId)?.click()}
                          >
                            上传补充材料
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="tasks-notice tasks-notice--info" role="note">
                        <span>
                          当前为
                          {session?.kind === 'service' ? '服务凭证' : '非人工身份'}
                          只读视图，补充澄清回复仅支持由具备权限的人工账号提交。
                        </span>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {/* Task-Level Input Attachments */}
          {inputAttachments.length > 0 && (
            <div className="td-stage-block">
              <span className="td-section-kicker">
                任务参考素材（{inputAttachments.length}）
              </span>
              <div className="td-media-grid">
                {inputAttachments.map((att) => (
                  <TaskMediaCard
                    key={att.attachmentId}
                    attachment={att}
                    token={token}
                    sessionGen={sessionGen}
                    getLiveSessionGen={getLiveSessionGen}
                    onBearerUnauthorized={handleMediaBearerUnauthorized}
                    onOpenDrawerPreview={(media) =>
                      handleOpenMediaPreviewByAttachment(media, '', '任务输入素材')
                    }
                  />
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* ── Middle: 动态执行时间线 ── */}
      <section ref={timelineSectionRef} className="td-card" aria-label="动态执行时间线">
        <div className="td-section-header">
          <h2 className="td-section-title">执行时间线</h2>
          <span className="td-section-meta">
            共 {timelineStages.length} 个有效执行阶段
          </span>
        </div>

        <Timeline
          stages={timelineStages}
          emptyText="当前任务尚未拆解执行阶段"
        />

        {/* Historical Superseded Steps (Collapsed, Chinese-mapped status only) */}
        {supersededSteps.length > 0 && (
          <details className="td-superseded-details">
            <summary className="td-superseded-summary">
              <span>▸ 查看已替换的历史步骤（{supersededSteps.length}）</span>
            </summary>
            <div className="td-superseded-list">
              {supersededSteps.map((oldStep) => {
                const supersededDisplay = getStepStatusDisplay({
                  status: oldStep.status,
                  inActivePlan: false,
                });
                return (
                  <div key={oldStep.stepId} className="td-superseded-item">
                    <span className="td-superseded-title">{oldStep.title}</span>
                    <div className="td-superseded-meta">
                      <span>方案 v{oldStep.planVersion}</span>
                      <Badge tone={supersededDisplay.tone} size="sm">
                        {supersededDisplay.userLabel}
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
          </details>
        )}
      </section>

      {/* ── Bottom: 成果交付与后续操作 ── */}
      <section className="td-card" aria-label="成果交付与后续操作">
        <div className="td-section-header">
          <h2 className="td-section-title">成果交付汇总</h2>
          <span className="td-section-meta">
            {deliverableSummaries.length > 0
              ? `共 ${deliverableSummaries.length} 项可审阅成果`
              : '成果生成后将自动归档在此处'}
          </span>
        </div>

        {deliverableSummaries.length === 0 ? (
          <EmptyState
            compact
            title="暂未生成最终交付成果"
            description="AI 团队完成对应阶段后，所有文档与媒体交付物将自动汇总并支持在线预览与下载。"
          />
        ) : (
          <div className="td-deliverables-grid">
            {deliverableSummaries.map((item) => {
              const reviewBadge = mapReviewStatusBadge(item.reviewStatus);
              const canDownloadItem =
                item.attachment !== null ||
                (item.textContent !== null && item.textContent.trim().length > 0);
              const isDownloadingThis =
                item.attachment !== null &&
                downloadingMediaId === item.attachment.attachmentId;

              return (
                <article key={item.id} className="td-deliverable-item">
                  <div className="td-deliverable-top">
                    <div className="td-deliverable-title-wrap">
                      <h3 className="td-deliverable-title">{item.title}</h3>
                      <span className="td-deliverable-sub">
                        来自阶段：{item.stepTitle}
                        {item.planVersion !== null && item.planVersion > 1
                          ? ` · 方案 v${item.planVersion}`
                          : ''}
                        {item.sourceCount > 0 ? ` · 引用 ${item.sourceCount} 个来源` : ''}
                      </span>
                    </div>
                    {reviewBadge !== null && (
                      <Badge tone={reviewBadge.tone} size="sm" dot>
                        {reviewBadge.label}
                      </Badge>
                    )}
                  </div>

                  {item.summary && item.summary.trim().length > 0 && (
                    <p className="td-deliverable-summary">{item.summary.trim()}</p>
                  )}

                  <div className="td-deliverable-footer">
                    <span className="td-section-meta">
                      {item.updatedAt ? `更新于 ${formatRelativeTime(item.updatedAt)}` : '已归档'}
                    </span>

                    <div className="td-actions-group">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setPreviewItem(item)}
                      >
                        预览成果
                      </Button>
                      {canDownloadItem && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={isDownloadingThis}
                          onClick={() => handleDownloadDeliverable(item)}
                        >
                          下载
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {/* Aggregated Source Citations */}
        {aggregatedSources.length > 0 && (
          <div className="td-stage-block">
            <span className="td-section-kicker">
              本任务引用来源总览（{aggregatedSources.length}）
            </span>
            <div className="td-sources-list">
              {aggregatedSources.map((entry) => {
                const badge = mapSourceKind(entry.source.kind);
                return (
                  <div key={entry.key} className="td-source-item">
                    <div className="td-source-head">
                      <Badge tone={badge.tone} size="sm">
                        {badge.label}
                      </Badge>
                      <span className="td-source-title">{entry.source.title}</span>
                      {entry.source.version !== undefined && entry.source.version !== null && (
                        <span className="td-source-meta">v{entry.source.version}</span>
                      )}
                      <span className="td-source-meta">
                        用于：{entry.stepTitles.join('、')}
                      </span>
                    </div>
                    {entry.source.excerptSummary &&
                      entry.source.excerptSummary.trim().length > 0 && (
                        <span className="td-source-excerpt">{entry.source.excerptSummary}</span>
                      )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Follow-up Actions */}
        <div className="td-followup-bar">
          <div className="td-followup-copy">
            <span className="td-followup-title">需要调整方案或补充新需求？</span>
            <span className="td-followup-desc">
              进入当前任务的 AI 对话工作区，继续在同一任务上下文中迭代修改或安排后续步骤。
            </span>
          </div>
          <div className="td-actions-group">
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                navigate({
                  space: 'workspace',
                  page: 'deliverables',
                  taskId: resolvedTaskId,
                })
              }
            >
              前往交付中心
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() =>
                navigate({
                  space: 'workspace',
                  page: 'conversations',
                  taskId: resolvedTaskId,
                })
              }
            >
              进入 AI 对话协作
            </Button>
          </div>
        </div>
      </section>

      {/* ── Cancel Confirmation Dialog ── */}
      <ConfirmDialog
        open={cancelDialogOpen}
        onClose={() => setCancelDialogOpen(false)}
        onConfirm={() => void handleConfirmCancelTask()}
        title="确认取消该任务？"
        description="取消后将中止尚未完成的执行阶段，已完成步骤的成果会被保留；已提交执行的外部操作无法自动撤销，系统将提供真实取消回执。"
        confirmLabel="确认取消任务"
        cancelLabel="再想想"
        tone="danger"
        busy={taskActionBusy}
      >
        <Textarea
          label="取消原因（选填）"
          rows={3}
          value={cancelReason}
          disabled={taskActionBusy}
          placeholder="可说明取消原因，例如业务目标调整或已改为人工处理…"
          onChange={(event) => setCancelReason(event.target.value)}
        />
      </ConfirmDialog>

      {/* ── Reject Step FAIL Confirmation Dialog strictly bound to step.resultId ── */}
      <ConfirmDialog
        open={rejectConfirm !== null}
        onClose={() => setRejectConfirm(null)}
        onConfirm={() => {
          if (
            rejectConfirm === null ||
            isRevalidating ||
            verifyingStepId !== null ||
            mutationsDisabledByGuard ||
            taskActionBusy ||
            token.trim().length === 0
          ) {
            return;
          }
          const match = deliverables?.steps.find((s) => s.stepId === rejectConfirm.stepId);
          const isMatchVerifying =
            match !== undefined &&
            (match.status.toUpperCase() === 'VERIFYING' || match.reviewStatus === 'PENDING_REVIEW');
          if (
            !isMatchVerifying ||
            match.resultId === null ||
            match.resultId.trim() !== rejectConfirm.resultId.trim()
          ) {
            const staleText = `步骤「${rejectConfirm.stepTitle}」的交付成果已刷新或状态已变更，原结果凭据已失效。请重新审阅最新成果后再确认驳回。`;
            setVerifyNoticeByStep((prev) => ({
              ...prev,
              [rejectConfirm.stepId]: {
                tone: 'warning',
                text: staleText,
              },
            }));
            if (!isMatchVerifying) {
              setTaskNotice({ tone: 'warning', text: staleText });
            }
            setRejectConfirm(null);
            return;
          }
          setRejectConfirm(null);
          void handleVerifyStep(match, 'FAIL');
        }}
        title="确认驳回该阶段成果？"
        description={
          rejectConfirm !== null
            ? `确认将「${task?.title ?? resolvedTaskId} / ${rejectConfirm.stepTitle}」（结果凭据 ${rejectConfirm.resultId.slice(0, 8)}）标记为验收未通过（驳回）吗？提交后该步骤将进入失败状态。`
            : ''
        }
        confirmLabel="确认驳回"
        cancelLabel="再检查一下"
        tone="danger"
        busy={verifyingStepId !== null || isRevalidating}
      >
        {isRevalidating ? (
          <p className="td-muted-note" role="status">
            正在刷新最新结果，请稍候...
          </p>
        ) : null}
      </ConfirmDialog>

      {/* ── Deliverable Preview Drawer ── */}
      <Drawer
        open={previewItem !== null}
        onClose={() => setPreviewItem(null)}
        title={previewItem?.title ?? '成果预览'}
        {...(previewItem !== null ? { subtitle: `所属阶段：${previewItem.stepTitle}` } : {})}
        width="lg"
      >
        {previewItem !== null &&
          (previewItem.attachment !== null ? (
            <MediaTicketPreview
              attachment={previewItem.attachment}
              kind={previewItem.kind}
              title={previewItem.title}
            />
          ) : (
            <FilePreview
              kind={previewItem.kind}
              title={previewItem.title}
              textContent={previewItem.textContent}
              {...(previewItem.textContent !== null && previewItem.textContent.trim().length > 0
                ? {
                    onDownload: () => handleDownloadDeliverable(previewItem),
                  }
                : {})}
            />
          ))}
      </Drawer>
    </div>
  );
}

export default TaskDetailPage;
