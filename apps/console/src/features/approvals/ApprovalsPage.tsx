import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import {
  answerClarificationApi,
  approvePendingActionByReviewRef,
  fetchApprovalHistoryApi,
  formatUserFacingError,
  newIdempotencyKey,
  OpcApiError,
  verifyStepApi,
  type ApprovalHistoryCategory,
  type ApprovalHistoryItemDto,
  type ApprovalHistoryResponseDto,
  type OpenClarificationDto,
  type PendingApprovalDto,
  type TaskDeliverableStepUserDto,
  type TaskDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter, type ApprovalsTab } from '../../app/router';
import { MarkdownView } from '../../components/MarkdownView';
import {
  ApprovalCard,
  Badge,
  Button,
  ConfirmDialog,
  Drawer,
  EmptyState,
  ErrorState,
  FilePreview,
  LoadingState,
  Progress,
  Tabs,
  Textarea,
  type TabItem,
} from '../../design-system/components';
import {
  evaluateApprovalEligibility,
  getApprovalBusinessTitle,
} from '../../design-system/status/approval-policy';
import {
  buildTaskFingerprint,
  countPendingVerifyingItems,
  formatFriendlyUsd,
  formatRelativeTime,
  formatUnavailableDeliverableMessage,
  isStepAwaitingVerification,
  isTerminalStatus,
  isVerifyingTaskCandidate,
  mergeClarificationOptionDraft,
} from '../../design-system/status/status-map';
import {
  buildCompactTextExcerpt,
  formatDateTimeFull,
  getSafeExternalHttpUrl,
  inferTextDeliverableKind,
  isAbortError,
  mapSourceKindLabel,
  triggerTextBlobDownload,
} from '../deliverables/deliverable-helpers';
import { MediaTicketPreview } from '../deliverables/MediaTicketPreview';
import './approvals.css';

interface VerifyingStepItem {
  readonly task: TaskDto;
  readonly step: TaskDeliverableStepUserDto;
  readonly planVersion: number | null;
}

interface ClarificationQueueItem {
  readonly task: TaskDto;
  readonly clarification: OpenClarificationDto;
}

interface StaleVerificationAlert {
  readonly previousResultId: string | null;
  readonly message: string;
}

interface RejectConfirmTarget {
  readonly taskId: string;
  readonly stepId: string;
  readonly stepTitle: string;
  readonly taskTitle: string;
  readonly resultId: string;
}

interface PreviewStepTarget {
  readonly taskId: string;
  readonly stepId: string;
}

interface FeedbackBanner {
  readonly tone: 'success' | 'warning' | 'danger' | 'info';
  readonly text: string;
  readonly taskId?: string;
}

type HistoryFilterCategory = 'all' | ApprovalHistoryCategory;

const HISTORY_INITIAL_LIMIT = 50;
const HISTORY_MAX_LIMIT = 100;

const HISTORY_FILTER_OPTIONS: readonly {
  readonly id: HistoryFilterCategory;
  readonly label: string;
}[] = [
  { id: 'all', label: '全部' },
  { id: 'action', label: '外部动作授权' },
  { id: 'verification', label: '阶段验收' },
  { id: 'clarification', label: '待澄清答复' },
] as const;

const RAW_UUID_EXACT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAW_UUID_GLOBAL_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function sanitizeHistoryTextForUser(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || RAW_UUID_EXACT_RE.test(trimmed)) {
    return null;
  }
  return trimmed.replace(RAW_UUID_GLOBAL_RE, '已脱敏编号');
}

function mapHistoryCategoryBadge(category: ApprovalHistoryCategory): {
  readonly label: string;
  readonly tone: 'primary' | 'info' | 'neutral';
} {
  switch (category) {
    case 'action':
      return { label: '外部动作授权', tone: 'primary' };
    case 'verification':
      return { label: '阶段验收', tone: 'info' };
    case 'clarification':
      return { label: '待澄清答复', tone: 'neutral' };
  }
}

function mapHistoryOutcomeDisplay(
  outcome: ApprovalHistoryItemDto['decisionOutcome'],
): {
  readonly label: string;
  readonly tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral';
  readonly cardAccent: 'success' | 'warning' | 'danger' | 'neutral';
} {
  switch (outcome) {
    case 'APPROVED':
      return { label: '已批准', tone: 'success', cardAccent: 'success' };
    case 'REVOKED':
      return { label: '已撤销', tone: 'danger', cardAccent: 'danger' };
    case 'EXPIRED_UNAPPROVED':
      return { label: '未审批已过期', tone: 'warning', cardAccent: 'warning' };
    case 'PASS':
      return { label: '验收通过', tone: 'success', cardAccent: 'success' };
    case 'RETRY':
      return { label: '退回重做', tone: 'warning', cardAccent: 'warning' };
    case 'FAIL':
      return { label: '已驳回', tone: 'danger', cardAccent: 'danger' };
    case 'ANSWERED':
      return { label: '已回复澄清', tone: 'success', cardAccent: 'success' };
    case 'CANCELLED':
      return { label: '已取消', tone: 'neutral', cardAccent: 'neutral' };
    case 'EXPIRED':
      return { label: '已过期', tone: 'neutral', cardAccent: 'neutral' };
  }
}

function mapHistorySecondaryLifecyclePill(item: ApprovalHistoryItemDto): string | null {
  if (item.decisionOutcome !== 'APPROVED') {
    return null;
  }
  const lifecycle = item.effectiveLifecycleStatus.trim().toUpperCase();
  if (lifecycle === 'EXHAUSTED') {
    return '已执行消耗';
  }
  if (lifecycle === 'EXPIRED') {
    return '授权已过期';
  }
  return null;
}

function formatHistoryActorAndTime(item: ApprovalHistoryItemDto): string {
  if (item.decisionOutcome === 'EXPIRED_UNAPPROVED') {
    if (item.decidedAt !== null) {
      return `系统自动过期（无人批准） · 过期时间：${formatDateTimeFull(item.decidedAt)}`;
    }
    return `系统自动过期（无人批准） · 记录时间：${formatDateTimeFull(item.recordedAt)}`;
  }
  const actorName = sanitizeHistoryTextForUser(item.actorName);
  if (actorName !== null && item.decidedAt !== null) {
    return `处理人：${actorName} · 处理时间：${formatDateTimeFull(item.decidedAt)}`;
  }
  if (item.decidedAt === null) {
    if (actorName !== null) {
      return `处理人：${actorName} · 记录时间：${formatDateTimeFull(item.recordedAt)}`;
    }
    const hasActor =
      (item.actorName !== null && item.actorName.trim().length > 0) ||
      item.actorPrincipalId !== null;
    if (
      !hasActor &&
      (item.decisionOutcome === 'EXPIRED' || item.decisionOutcome === 'CANCELLED')
    ) {
      return `系统自动关闭（无人工答复） · 创建时间：${formatDateTimeFull(item.recordedAt)}`;
    }
    return `记录时间：${formatDateTimeFull(item.recordedAt)}`;
  }
  return `处理时间：${formatDateTimeFull(item.decidedAt)}`;
}

function formatHistoryPriorApprovalNote(item: ApprovalHistoryItemDto): string | null {
  if (item.decisionOutcome !== 'REVOKED') {
    return null;
  }
  const priorName = sanitizeHistoryTextForUser(item.approverName);
  const priorAt = item.approvedAt ?? null;
  if (priorName !== null && priorAt !== null) {
    return `原批准人：${priorName}（${formatDateTimeFull(priorAt)}）`;
  }
  if (priorName !== null) {
    return `原批准人：${priorName}`;
  }
  if (priorAt !== null) {
    return `原批准时间：${formatDateTimeFull(priorAt)}`;
  }
  return null;
}

function mapHistoryNotesLabel(category: ApprovalHistoryCategory): string {
  switch (category) {
    case 'verification':
      return '验收说明';
    case 'clarification':
      return '澄清答复';
    case 'action':
      return '审批 / 撤销说明';
  }
}

function getHistoryCategoryCount(
  counts: ApprovalHistoryResponseDto['counts'] | null,
  filter: HistoryFilterCategory,
): number | null {
  if (counts === null) {
    return null;
  }
  switch (filter) {
    case 'all':
      return counts.total;
    case 'action':
      return counts.action;
    case 'verification':
      return counts.verification;
    case 'clarification':
      return counts.clarification;
  }
}

function isNonTerminalClarificationCandidate(task: TaskDto): boolean {
  return !isTerminalStatus(task.status);
}

function mapAcceptanceCheckBadge(
  status: 'AUTO_PASSED' | 'NEEDS_USER_REVIEW' | 'FAILED',
): { readonly label: string; readonly tone: 'success' | 'warning' | 'danger' } {
  switch (status) {
    case 'AUTO_PASSED':
      return { label: '自动核验通过', tone: 'success' };
    case 'NEEDS_USER_REVIEW':
      return { label: '需人工复核', tone: 'warning' };
    case 'FAILED':
      return { label: '未通过', tone: 'danger' };
  }
}

export function ApprovalsPage(): React.JSX.Element {
  const { token, session, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const {
    overview,
    approvals,
    guardState,
    guardStale,
    coreError,
    coreForbidden,
    refreshing,
    refreshCore,
    markGuardStale,
    userDeliverablesByTask,
    taskErrorsByTask,
    revalidatingDeliverablesByTask,
    loadUserDeliverables,
    invalidateTaskCache,
    hydrateUserDeliverables,
    hydrationProgress,
  } = useWorkspaceData();
  const { route, navigate } = useRouter();

  const explicitTab: ApprovalsTab | undefined =
    route.space === 'workspace' && route.page === 'approvals' ? route.tab : undefined;
  const overviewTasksForDefault = overview?.tasks ?? [];
  const hasVerifyingDefault = overviewTasksForDefault.some(isVerifyingTaskCandidate);
  const activeTab: ApprovalsTab =
    explicitTab !== undefined
      ? explicitTab
      : approvals.length > 0
        ? 'actions'
        : hasVerifyingDefault
          ? 'verifications'
          : 'actions';

  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);

  // Tab 1: External action approval state
  const [approvingId, setApprovingId] = useState<string | null>(null);

  // Tab 2: Verification state
  const [verifyNotesByStepId, setVerifyNotesByStepId] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [pendingVerdict, setPendingVerdict] = useState<{
    readonly stepId: string;
    readonly verdict: 'PASS' | 'RETRY' | 'FAIL';
    readonly resultId: string;
  } | null>(null);
  const [verifyErrorByStepId, setVerifyErrorByStepId] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [staleAlertByStepId, setStaleAlertByStepId] = useState<
    Readonly<Record<string, StaleVerificationAlert>>
  >({});
  const [rejectConfirm, setRejectConfirm] = useState<RejectConfirmTarget | null>(null);
  const [previewTarget, setPreviewTarget] = useState<PreviewStepTarget | null>(null);

  // Tab 3: Clarification state
  const [clarDraftById, setClarDraftById] = useState<Readonly<Record<string, string>>>({});
  const [answeringId, setAnsweringId] = useState<string | null>(null);
  const [clarErrorById, setClarErrorById] = useState<Readonly<Record<string, string>>>({});

  // Tab 4: Backend-backed Approval History archive state (UX-011)
  const [historyFilter, setHistoryFilter] = useState<HistoryFilterCategory>('all');
  const [historyLimit, setHistoryLimit] = useState<number>(HISTORY_INITIAL_LIMIT);
  const [historyItems, setHistoryItems] = useState<readonly ApprovalHistoryItemDto[]>([]);
  const [historyCounts, setHistoryCounts] = useState<ApprovalHistoryResponseDto['counts'] | null>(
    null,
  );
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [historyLoadedFilter, setHistoryLoadedFilter] = useState<HistoryFilterCategory | null>(
    null,
  );
  const [historyLoadedLimit, setHistoryLoadedLimit] = useState<number>(HISTORY_INITIAL_LIMIT);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const isMountedRef = useRef<boolean>(true);
  const mutationAbortRef = useRef<AbortController | null>(null);
  const manualHydrationAbortRef = useRef<AbortController | null>(null);
  const historyAbortRef = useRef<AbortController | null>(null);
  const historyReqSeqRef = useRef<number>(0);
  const historyFetchedForSessionRef = useRef<number | null>(null);
  const historyFilterRef = useRef<HistoryFilterCategory>(historyFilter);
  historyFilterRef.current = historyFilter;
  const historyLimitRef = useRef<number>(historyLimit);
  historyLimitRef.current = historyLimit;
  const lastForcedSessionRef = useRef<number | null>(null);

  // Reset all transient local state on session switch or sign-out
  useEffect(() => {
    mutationAbortRef.current?.abort();
    mutationAbortRef.current = null;
    manualHydrationAbortRef.current?.abort();
    manualHydrationAbortRef.current = null;
    historyAbortRef.current?.abort();
    historyAbortRef.current = null;
    historyReqSeqRef.current += 1;
    historyFetchedForSessionRef.current = null;
    lastForcedSessionRef.current = null;
    setFeedback(null);
    setApprovingId(null);
    setVerifyNotesByStepId({});
    setPendingVerdict(null);
    setVerifyErrorByStepId({});
    setStaleAlertByStepId({});
    setRejectConfirm(null);
    setPreviewTarget(null);
    setClarDraftById({});
    setAnsweringId(null);
    setClarErrorById({});
    setHistoryFilter('all');
    setHistoryLimit(HISTORY_INITIAL_LIMIT);
    setHistoryItems([]);
    setHistoryCounts(null);
    setHistoryLoading(false);
    setHistoryLoadedFilter(null);
    setHistoryLoadedLimit(HISTORY_INITIAL_LIMIT);
    setHistoryError(null);
  }, [sessionGen]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      manualHydrationAbortRef.current?.abort();
      manualHydrationAbortRef.current = null;
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
    };
  }, []);

  const loadApprovalHistory = useCallback(
    async (
      category: HistoryFilterCategory,
      reqGenOverride?: number,
      limitOverride?: number,
    ): Promise<void> => {
      if (token.trim().length === 0 || coreForbidden) {
        return;
      }
      const reqGen = reqGenOverride ?? getLiveSessionGen();
      const effectiveLimit = limitOverride ?? historyLimitRef.current;
      historyAbortRef.current?.abort();
      const controller = new AbortController();
      historyAbortRef.current = controller;
      const reqSeq = ++historyReqSeqRef.current;

      setHistoryLoading(true);
      setHistoryError(null);

      try {
        const response = await fetchApprovalHistoryApi(
          token,
          { category, limit: effectiveLimit },
          controller.signal,
        );
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          getLiveSessionGen() !== reqGen ||
          historyReqSeqRef.current !== reqSeq
        ) {
          return;
        }
        setHistoryItems(response.items);
        setHistoryCounts(response.counts);
        setHistoryLoadedFilter(category);
        setHistoryLoadedLimit(effectiveLimit);
        setHistoryError(null);
      } catch (err: unknown) {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          getLiveSessionGen() !== reqGen ||
          historyReqSeqRef.current !== reqSeq ||
          isAbortError(err)
        ) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        setHistoryError(formatUserFacingError(err));
      } finally {
        if (historyAbortRef.current === controller) {
          historyAbortRef.current = null;
        }
        if (
          isMountedRef.current &&
          getLiveSessionGen() === reqGen &&
          historyReqSeqRef.current === reqSeq
        ) {
          setHistoryLoading(false);
        }
      }
    },
    [coreForbidden, getLiveSessionGen, handleUnauthorized, token],
  );

  // Load real backend-backed approval history on session load and whenever the history tab/filter/limit is active
  useEffect(() => {
    if (token.trim().length === 0 || coreForbidden) {
      return;
    }
    const needsSessionLoad = historyFetchedForSessionRef.current !== sessionGen;
    if (needsSessionLoad || activeTab === 'history') {
      historyFetchedForSessionRef.current = sessionGen;
      void loadApprovalHistory(historyFilter, undefined, historyLimit);
    }
  }, [
    activeTab,
    coreForbidden,
    historyFilter,
    historyLimit,
    loadApprovalHistory,
    sessionGen,
    token,
  ]);

  // Guard lifecycle calculation (INV-4)
  const isGuardBlocked = guardState !== 'active' || guardStale;
  const guardBlockedReason = useMemo<string | null>(() => {
    if (guardState === 'stopped') {
      return '当前工作空间已触发紧急暂停，已禁止所有外部动作授权、成果验收与澄清回复操作，恢复运行后方可继续。';
    }
    if (guardState === 'loading') {
      return '正在同步工作空间运行态安全状态，同步完成前暂禁止执行审批与变更操作。';
    }
    if (guardState === 'error') {
      return '工作空间运行态同步失败，请先刷新确认系统状态正常后再执行审批或验收。';
    }
    if (guardStale) {
      return '工作空间状态可能已过期，正在重新核验最新运行态，请稍候完成后再操作。';
    }
    return null;
  }, [guardState, guardStale]);

  const overviewTasks = overview?.tasks ?? [];
  const taskById = useMemo(() => {
    const map = new Map<string, TaskDto>();
    for (const task of overviewTasks) {
      map.set(task.taskId, task);
    }
    return map;
  }, [overviewTasks]);

  const verifyingCandidateTasks = useMemo(
    () => overviewTasks.filter(isVerifyingTaskCandidate),
    [overviewTasks],
  );

  const clarificationCandidateTasks = useMemo(
    () => overviewTasks.filter(isNonTerminalClarificationCandidate),
    [overviewTasks],
  );

  // Ordered candidate IDs for bounded hydration (max 4 concurrent in WorkspaceDataProvider)
  const orderedHydrationIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    const pushTask = (task: TaskDto) => {
      if (!seen.has(task.taskId)) {
        seen.add(task.taskId);
        ids.push(task.taskId);
      }
    };
    if (activeTab === 'clarifications') {
      for (const task of clarificationCandidateTasks) pushTask(task);
      for (const task of verifyingCandidateTasks) pushTask(task);
    } else {
      for (const task of verifyingCandidateTasks) pushTask(task);
      for (const task of clarificationCandidateTasks) pushTask(task);
    }
    return ids;
  }, [activeTab, clarificationCandidateTasks, verifyingCandidateTasks]);

  const orderedHydrationIdsRef = useRef<readonly string[]>(orderedHydrationIds);
  orderedHydrationIdsRef.current = orderedHydrationIds;

  const hydrationSignature = useMemo(
    () =>
      orderedHydrationIds
        .map((id) => `${id}:${buildTaskFingerprint(taskById.get(id))}`)
        .join('|'),
    [orderedHydrationIds, taskById],
  );

  const hasOverview = overview !== null;

  useEffect(() => {
    const ids = orderedHydrationIdsRef.current;
    if (!hasOverview || ids.length === 0) {
      return;
    }
    const controller = new AbortController();
    const force = lastForcedSessionRef.current !== sessionGen;
    if (force) {
      lastForcedSessionRef.current = sessionGen;
    }
    void hydrateUserDeliverables(
      ids,
      force ? { force: true, signal: controller.signal } : { signal: controller.signal },
    );
    return () => {
      controller.abort();
    };
  }, [hasOverview, hydrateUserDeliverables, hydrationSignature, sessionGen]);

  // Tab 2 items: hydrated verifying steps + loading/error tracking
  const verifyingQueue = useMemo(() => {
    const items: VerifyingStepItem[] = [];
    const loadingTasks: TaskDto[] = [];
    const erroredTasks: { readonly task: TaskDto; readonly message: string }[] = [];

    for (const task of verifyingCandidateTasks) {
      const dto = userDeliverablesByTask[task.taskId];
      if (dto === undefined) {
        const err = taskErrorsByTask[task.taskId];
        if (err !== undefined) {
          erroredTasks.push({ task, message: err.message });
        } else {
          loadingTasks.push(task);
        }
        continue;
      }

      for (const step of dto.steps) {
        if (isStepAwaitingVerification(step)) {
          items.push({
            task,
            step,
            planVersion: step.planVersion ?? dto.planVersion ?? task.planVersion ?? null,
          });
        }
      }
    }

    return {
      items,
      loadingTasks,
      erroredTasks,
      badgeCount: countPendingVerifyingItems(overview, userDeliverablesByTask),
    };
  }, [overview, taskErrorsByTask, userDeliverablesByTask, verifyingCandidateTasks]);

  // Tab 3 items: open clarifications & completion indicators strictly against ALL non-terminal candidates
  const clarificationQueue = useMemo(() => {
    const items: ClarificationQueueItem[] = [];
    let erroredCandidateCount = 0;
    let checkedCandidateCount = 0;
    let pendingCandidateCount = 0;
    let revalidatingCandidateCount = 0;

    for (const task of clarificationCandidateTasks) {
      const dto = userDeliverablesByTask[task.taskId];
      const err = taskErrorsByTask[task.taskId];
      const isReval = Boolean(revalidatingDeliverablesByTask[task.taskId]);
      if (isReval) {
        revalidatingCandidateCount += 1;
      }
      if (dto !== undefined && dto.openClarifications !== undefined) {
        for (const clar of dto.openClarifications) {
          items.push({ task, clarification: clar });
        }
      }
      if (err !== undefined) {
        erroredCandidateCount += 1;
      }
      if (dto === undefined && err === undefined) {
        pendingCandidateCount += 1;
      } else if (!isReval) {
        checkedCandidateCount += 1;
      }
    }

    const totalCandidateCount = clarificationCandidateTasks.length;
    const running =
      hasOverview &&
      totalCandidateCount > 0 &&
      (revalidatingCandidateCount > 0 ||
        (hydrationProgress.running && checkedCandidateCount < totalCandidateCount) ||
        pendingCandidateCount > 0);

    return {
      items,
      erroredCandidateCount,
      checkedCandidateCount,
      pendingCandidateCount,
      totalCandidateCount,
      running,
    };
  }, [
    clarificationCandidateTasks,
    hasOverview,
    hydrationProgress.running,
    revalidatingDeliverablesByTask,
    taskErrorsByTask,
    userDeliverablesByTask,
  ]);

  // Active preview drawer item for Tab 2
  const activePreviewStep = useMemo<VerifyingStepItem | null>(() => {
    if (previewTarget === null) {
      return null;
    }
    const found = verifyingQueue.items.find(
      (item) =>
        item.task.taskId === previewTarget.taskId && item.step.stepId === previewTarget.stepId,
    );
    if (found !== undefined) {
      return found;
    }
    // Fallback to raw hydrated deliverables in case step transitioned while drawer is open
    const task = taskById.get(previewTarget.taskId);
    const dto = userDeliverablesByTask[previewTarget.taskId];
    const step = dto?.steps.find((s) => s.stepId === previewTarget.stepId);
    if (task !== undefined && step !== undefined) {
      return {
        task,
        step,
        planVersion: step.planVersion ?? dto?.planVersion ?? task.planVersion ?? null,
      };
    }
    return null;
  }, [previewTarget, taskById, userDeliverablesByTask, verifyingQueue.items]);

  // Auto-invalidate reject confirm dialog if step's resultId changed or disappeared
  useEffect(() => {
    if (rejectConfirm === null) {
      return;
    }
    const match = verifyingQueue.items.find(
      (item) =>
        item.task.taskId === rejectConfirm.taskId && item.step.stepId === rejectConfirm.stepId,
    );
    if (match === undefined || match.step.resultId !== rejectConfirm.resultId) {
      setRejectConfirm(null);
    }
  }, [rejectConfirm, verifyingQueue.items]);

  const handleTabChange = useCallback(
    (nextId: string): void => {
      if (
        nextId === 'actions' ||
        nextId === 'verifications' ||
        nextId === 'clarifications' ||
        nextId === 'history'
      ) {
        navigate({ space: 'workspace', page: 'approvals', tab: nextId });
      }
    },
    [navigate],
  );

  const handleRefreshAll = useCallback((): void => {
    const reqGen = getLiveSessionGen();
    manualHydrationAbortRef.current?.abort();
    const controller = new AbortController();
    manualHydrationAbortRef.current = controller;
    setFeedback(null);
    void loadApprovalHistory(historyFilterRef.current, reqGen);
    void refreshCore(reqGen).then(() => {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen
      ) {
        return;
      }
      const ids = orderedHydrationIdsRef.current;
      if (ids.length > 0) {
        void hydrateUserDeliverables(ids, { force: true, signal: controller.signal });
      }
    });
  }, [getLiveSessionGen, hydrateUserDeliverables, loadApprovalHistory, refreshCore]);

  // ── Tab 1 Mutation: External Action Approval (INV-2) ──
  const handleApproveAction = useCallback(
    async (approval: PendingApprovalDto, reviewRef: string): Promise<void> => {
      if (approvingId !== null || isGuardBlocked) {
        return;
      }
      const evaluation = evaluateApprovalEligibility(approval, session);
      const trimmedRef = reviewRef.trim();
      if (!evaluation.canApproveInConsole || evaluation.state !== 'reviewable' || trimmedRef.length === 0) {
        setFeedback({
          tone: 'warning',
          text: evaluation.reasonText ?? '当前审批条目不满足控制台批准条件，请刷新后重新核对。',
        });
        return;
      }

      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setApprovingId(approval.approvalId);
      setFeedback(null);

      try {
        await approvePendingActionByReviewRef(token, approval.approvalId, trimmedRef, {
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }
        setFeedback({
          tone: 'success',
          text: `已授权执行「${getApprovalBusinessTitle(approval)}」，服务端正在推进对应操作。`,
        });
        await Promise.all([
          refreshCore(reqGen),
          loadApprovalHistory(historyFilterRef.current, reqGen),
        ]);
      } catch (err: unknown) {
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (
          err instanceof OpcApiError &&
          (err.code === 'COMPANY_STOPPED' || err.status === 409 || err.code === 'CONFLICT_CAS')
        ) {
          markGuardStale(reqGen);
        }
        let errMessage = formatUserFacingError(err);
        if (err instanceof OpcApiError && err.code === 'SEPARATION_OF_DUTIES_VIOLATION') {
          errMessage =
            '触发职责分离限制：操作发起人不可自行批准该外部动作，请由其他具备审批权限的负责人审核。';
        } else if (
          err instanceof OpcApiError &&
          (err.status === 409 || err.code === 'CONFLICT_CAS')
        ) {
          errMessage =
            '审批核验凭据或业务条款已发生变化，已为您同步最新列表，请重新展开核对条款后再批准。';
        }
        setFeedback({
          tone: 'danger',
          text: `审批提交失败：${errMessage}`,
        });
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setApprovingId((curr) => (curr === approval.approvalId ? null : curr));
        }
      }
    },
    [
      approvingId,
      getLiveSessionGen,
      handleUnauthorized,
      isGuardBlocked,
      loadApprovalHistory,
      markGuardStale,
      refreshCore,
      session,
      token,
    ],
  );

  // ── Tab 2 Mutation: Step Verification bound to expectedResultId (INV-3) ──
  const executeVerifyStep = useCallback(
    async (
      taskId: string,
      step: TaskDeliverableStepUserDto,
      verdict: 'PASS' | 'RETRY' | 'FAIL',
    ): Promise<void> => {
      if (Boolean(revalidatingDeliverablesByTask[taskId])) {
        return;
      }
      if (pendingVerdict !== null || isGuardBlocked) {
        return;
      }
      const expectedResultId = step.resultId?.trim() ?? '';
      if (expectedResultId.length === 0) {
        setVerifyErrorByStepId((prev) => ({
          ...prev,
          [step.stepId]: '缺少交付结果凭据（resultId），无法提交验收，请先刷新获取最新成果。',
        }));
        return;
      }

      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setPendingVerdict({ stepId: step.stepId, verdict, resultId: expectedResultId });
      setRejectConfirm(null);
      setFeedback(null);
      setVerifyErrorByStepId((prev) => {
        if (!(step.stepId in prev)) return prev;
        const next = { ...prev };
        delete next[step.stepId];
        return next;
      });

      const trimmedNotes = (verifyNotesByStepId[step.stepId] ?? '').trim();
      const evidenceRef = `approvals-center:${verdict.toLowerCase()}:${expectedResultId}`;

      try {
        await verifyStepApi(token, step.stepId, verdict, evidenceRef, {
          expectedResultId,
          ...(trimmedNotes.length > 0 ? { notes: trimmedNotes } : {}),
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }

        setVerifyNotesByStepId((prev) => {
          if (!(step.stepId in prev)) return prev;
          const next = { ...prev };
          delete next[step.stepId];
          return next;
        });
        setStaleAlertByStepId((prev) => {
          if (!(step.stepId in prev)) return prev;
          const next = { ...prev };
          delete next[step.stepId];
          return next;
        });

        const okText =
          verdict === 'PASS'
            ? `已确认「${step.title}」验收通过。`
            : verdict === 'RETRY'
              ? `已将修改意见退回给 AI 团队，正在重新执行「${step.title}」。`
              : `已驳回「${step.title}」并标记为未通过。`;
        setFeedback({ tone: 'success', text: okText });

        invalidateTaskCache(taskId);
        await Promise.all([
          loadUserDeliverables(taskId, { force: true }).catch(() => null),
          refreshCore(reqGen),
          loadApprovalHistory(historyFilterRef.current, reqGen),
        ]);
      } catch (err: unknown) {
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }

        // INV-3: On 409 CONFLICT_CAS, mark guard stale synchronously, invalidate task cache,
        // reload fresh deliverables, clear pending verdict state, and require fresh human review.
        if (err instanceof OpcApiError && (err.status === 409 || err.code === 'CONFLICT_CAS')) {
          markGuardStale(reqGen);
          setPendingVerdict(null);
          setRejectConfirm(null);
          setStaleAlertByStepId((prev) => ({
            ...prev,
            [step.stepId]: {
              previousResultId: expectedResultId,
              message:
                '该步骤已产出更新版本的交付成果（409 版本冲突）。系统已自动刷新最新内容并清空待提交结论，请重新查看最新成果后再提交验收。',
            },
          }));
          setFeedback({
            tone: 'warning',
            text: `「${step.title}」的交付成果已更新，已为您刷新最新版本，请重新核对后再验收。`,
          });
          invalidateTaskCache(taskId);
          await loadUserDeliverables(taskId, { force: true }).catch(() => null);
          return;
        }

        if (err instanceof OpcApiError && err.code === 'COMPANY_STOPPED') {
          markGuardStale(reqGen);
        }

        setVerifyErrorByStepId((prev) => ({
          ...prev,
          [step.stepId]: formatUserFacingError(err),
        }));
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setPendingVerdict((curr) => (curr?.stepId === step.stepId ? null : curr));
        }
      }
    },
    [
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardBlocked,
      loadApprovalHistory,
      loadUserDeliverables,
      markGuardStale,
      pendingVerdict,
      refreshCore,
      revalidatingDeliverablesByTask,
      token,
      verifyNotesByStepId,
    ],
  );

  const acknowledgeStaleAlert = useCallback((stepId: string): void => {
    setStaleAlertByStepId((prev) => {
      if (!(stepId in prev)) return prev;
      const next = { ...prev };
      delete next[stepId];
      return next;
    });
  }, []);

  // ── Tab 3 Mutation: Answer Clarification (INV-1) ──
  const handleSelectClarOption = useCallback(
    (clar: OpenClarificationDto, option: string): void => {
      if (session?.kind !== 'human') {
        return;
      }
      setClarDraftById((prev) => ({
        ...prev,
        [clar.clarificationId]: mergeClarificationOptionDraft(
          prev[clar.clarificationId],
          option,
          clar.options,
        ),
      }));
    },
    [session?.kind],
  );

  const handleSubmitClarification = useCallback(
    async (clar: OpenClarificationDto): Promise<void> => {
      if (session?.kind !== 'human' || answeringId !== null || isGuardBlocked) {
        return;
      }
      const trimmedAnswer = (clarDraftById[clar.clarificationId] ?? '').trim();
      if (trimmedAnswer.length === 0) {
        return;
      }

      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setAnsweringId(clar.clarificationId);
      setFeedback(null);
      setClarErrorById((prev) => {
        if (!(clar.clarificationId in prev)) return prev;
        const next = { ...prev };
        delete next[clar.clarificationId];
        return next;
      });

      try {
        await answerClarificationApi(
          token,
          clar.clarificationId,
          {
            answerText: trimmedAnswer,
            idempotencyKey: newIdempotencyKey(),
          },
          controller.signal,
        );
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }

        setClarDraftById((prev) => {
          if (!(clar.clarificationId in prev)) return prev;
          const next = { ...prev };
          delete next[clar.clarificationId];
          return next;
        });
        setFeedback({
          tone: 'success',
          text: `已提交对「${clar.stepTitle}」的澄清回答，AI 团队将据此继续推进任务。`,
          taskId: clar.taskId,
        });

        invalidateTaskCache(clar.taskId);
        await Promise.all([
          loadUserDeliverables(clar.taskId, { force: true }).catch(() => null),
          refreshCore(reqGen),
          loadApprovalHistory(historyFilterRef.current, reqGen),
        ]);
      } catch (err: unknown) {
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen || isAbortError(err)) {
          return;
        }
        // Only Bearer 401 signs out; 403/404 renders inline error preserving session (INV-1)!
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (
          err instanceof OpcApiError &&
          (err.code === 'COMPANY_STOPPED' || err.status === 409 || err.code === 'CONFLICT_CAS')
        ) {
          markGuardStale(reqGen);
          if (err.status === 409 || err.code === 'CONFLICT_CAS') {
            invalidateTaskCache(clar.taskId);
            void loadUserDeliverables(clar.taskId, { force: true }).catch(() => null);
          }
        }
        let message = formatUserFacingError(err);
        if (
          err instanceof OpcApiError &&
          (err.status === 403 ||
            err.code === 'FORBIDDEN' ||
            err.status === 404 ||
            err.code === 'NOT_FOUND_OR_FORBIDDEN')
        ) {
          message =
            '当前账号无权回复该任务的澄清问题（仅任务发起人、负责人、组织负责人或受托人可提交回答），您的登录会话保持有效。';
        }
        setClarErrorById((prev) => ({
          ...prev,
          [clar.clarificationId]: message,
        }));
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setAnsweringId((curr) => (curr === clar.clarificationId ? null : curr));
        }
      }
    },
    [
      answeringId,
      clarDraftById,
      getLiveSessionGen,
      handleUnauthorized,
      invalidateTaskCache,
      isGuardBlocked,
      loadApprovalHistory,
      loadUserDeliverables,
      markGuardStale,
      refreshCore,
      session?.kind,
      token,
    ],
  );

  const openTaskDetail = useCallback(
    (taskId: string): void => {
      setPreviewTarget(null);
      navigate({ space: 'workspace', page: 'task-detail', taskId });
    },
    [navigate],
  );

  // 3 server-authoritative pending tabs + 1 backend-backed historical archive tab (UX-011)
  const tabItems = useMemo<readonly TabItem[]>(
    () => [
      {
        id: 'actions',
        label: '外部动作授权',
        count: approvals.length,
        badgeTone: approvals.length > 0 ? 'danger' : 'neutral',
      },
      {
        id: 'verifications',
        label: '待验收成果',
        count: verifyingQueue.badgeCount,
        badgeTone: verifyingQueue.badgeCount > 0 ? 'warning' : 'neutral',
      },
      {
        id: 'clarifications',
        label: '待澄清问题',
        count:
          clarificationQueue.running && clarificationQueue.items.length === 0
            ? '…'
            : clarificationQueue.items.length,
        badgeTone: clarificationQueue.items.length > 0 ? 'info' : 'neutral',
      },
      {
        id: 'history',
        label: '已处理归档',
        ...(historyCounts !== null && historyCounts.total > 0
          ? { count: historyCounts.total, badgeTone: 'neutral' as const }
          : {}),
      },
    ],
    [
      approvals.length,
      clarificationQueue.items.length,
      clarificationQueue.running,
      historyCounts,
      verifyingQueue.badgeCount,
    ],
  );

  const totalPendingCount =
    approvals.length + verifyingQueue.badgeCount + clarificationQueue.items.length;

  const hasSuccessfulOverview = overview !== null && !coreForbidden && coreError === null;

  const isPendingQueueHydrating =
    (overview === null && !coreForbidden && coreError === null) ||
    (overview === null && refreshing) ||
    verifyingQueue.loadingTasks.length > 0 ||
    clarificationQueue.running;

  const isPendingQueueUnavailable =
    !isPendingQueueHydrating &&
    (!hasSuccessfulOverview ||
      verifyingQueue.erroredTasks.length > 0 ||
      clarificationQueue.erroredCandidateCount > 0);

  const syncPercent =
    hydrationProgress.total > 0
      ? Math.min(100, Math.round((hydrationProgress.checked / hydrationProgress.total) * 100))
      : 0;

  const clarificationSyncPercent =
    clarificationQueue.totalCandidateCount > 0
      ? Math.min(
          100,
          Math.round(
            (clarificationQueue.checkedCandidateCount / clarificationQueue.totalCandidateCount) *
              100,
          ),
        )
      : 0;

  // Text preview metadata for active verification drawer
  const activePreviewTextInfo = useMemo(() => {
    if (activePreviewStep === null) {
      return null;
    }
    const raw =
      (activePreviewStep.step.deliverableText ?? '').trim().length > 0
        ? activePreviewStep.step.deliverableText!
        : (activePreviewStep.step.summary ?? '').trim().length > 0
          ? activePreviewStep.step.summary!
          : null;
    if (raw === null) {
      return null;
    }
    return inferTextDeliverableKind(raw, activePreviewStep.step.title);
  }, [activePreviewStep]);

  return (
    <div className="appr-page">
      <header className="appr-header">
        <div className="appr-header-text">
          <div className="appr-title-row">
            <h1 className="appr-title">待我审批</h1>
            <Badge
              tone={
                totalPendingCount > 0
                  ? 'warning'
                  : isPendingQueueHydrating || isPendingQueueUnavailable
                    ? 'neutral'
                    : 'success'
              }
              size="sm"
              dot
            >
              {totalPendingCount > 0
                ? `共 ${totalPendingCount} 项待处理`
                : isPendingQueueHydrating
                  ? '待办加载中…'
                  : isPendingQueueUnavailable
                    ? '待办状态暂不可用'
                    : '待办队列已清空'}
            </Badge>
          </div>
          <p className="appr-subtitle">
            统一处理外部高风险动作授权、阶段交付成果验收与 AI 团队待澄清问题，所有状态实时与服务端保持一致。
          </p>
        </div>

        <div className="appr-header-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={
              refreshing ||
              hydrationProgress.running ||
              clarificationQueue.running ||
              (activeTab === 'history' && historyLoading)
            }
            onClick={handleRefreshAll}
          >
            刷新待办队列
          </Button>
        </div>
      </header>

      {/* Kill-Switch / Guard State Banner (INV-4) */}
      {isGuardBlocked && guardBlockedReason !== null && (
        <div
          className={`appr-banner appr-banner--${guardState === 'stopped' ? 'danger' : 'warning'}`}
          role="alert"
        >
          <div className="appr-banner-body">
            <span className="appr-banner-title">
              {guardState === 'stopped' ? '工作空间已触发紧急暂停' : '正在核验工作空间运行状态'}
            </span>
            <span>{guardBlockedReason}</span>
          </div>
          <div className="appr-banner-actions">
            {guardState === 'stopped' ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => navigate({ space: 'ops', category: 'governance' })}
              >
                前往治理与安全查看恢复
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                loading={refreshing}
                onClick={() => void refreshCore(getLiveSessionGen())}
              >
                立即同步状态
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Core auth/fetch errors (never signs out on 403) */}
      {coreForbidden && (
        <ErrorState
          title="无权加载工作区待办概览"
          message={coreError ?? '当前账号缺少查看概览权限（view.query），请联系管理员核实权限。'}
          onRetry={() => void refreshCore(getLiveSessionGen())}
        />
      )}

      {!coreForbidden && coreError !== null && (
        <ErrorState
          compact
          title="同步待办状态遇到问题"
          message={coreError}
          onRetry={() => void refreshCore(getLiveSessionGen())}
        />
      )}

      {/* Action feedback banner */}
      {feedback !== null && (
        <div
          className={`appr-banner appr-banner--${feedback.tone}`}
          role={feedback.tone === 'danger' || feedback.tone === 'warning' ? 'alert' : 'status'}
          aria-live="polite"
        >
          <span>{feedback.text}</span>
          <div className="appr-banner-actions">
            {feedback.taskId !== undefined && feedback.taskId.trim().length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => openTaskDetail(feedback.taskId!)}
              >
                查看任务进展
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => setFeedback(null)}>
              关闭
            </Button>
          </div>
        </div>
      )}

      {/* 3 Server-Authoritative Pending Tabs + 1 Real Backend-Backed History Archive Tab */}
      <div className="appr-tabs-bar">
        <Tabs
          ariaLabel="待我审批队列分类"
          variant="underline"
          items={tabItems}
          activeId={activeTab}
          onChange={handleTabChange}
        />
      </div>

      {/* ── TAB 1: 外部动作授权 (actions) ── */}
      {activeTab === 'actions' && (
        <section className="appr-panel" role="tabpanel" aria-label="外部动作授权">
          {overview === null && approvals.length === 0 && !coreForbidden ? (
            <LoadingState label="正在拉取待授权外部动作…" rows={3} />
          ) : approvals.length === 0 ? (
            <EmptyState
              title="暂无待授权的外部动作"
              description="当 AI 团队准备执行付款、发送外部邮件、内容发布或不可逆变更时，系统会在此拦截并等待您核对业务条款后授权。"
            />
          ) : (
            <div className="appr-list">
              {approvals.map((approval) => (
                <ApprovalCard
                  key={approval.approvalId}
                  approval={approval}
                  session={session}
                  taskTitle={taskById.get(approval.taskId)?.title ?? null}
                  companyStopped={guardState === 'stopped'}
                  guardBlockedReason={guardBlockedReason}
                  approving={approvingId === approval.approvalId}
                  onApprove={(item, reviewRef) => void handleApproveAction(item, reviewRef)}
                  onOpenTask={openTaskDetail}
                  showTechnicalDetails={false}
                />
              ))}
            </div>
          )}
        </section>
      )}

      {/* ── TAB 2: 待验收成果 (verifications) ── */}
      {activeTab === 'verifications' && (
        <section className="appr-panel" role="tabpanel" aria-label="待验收成果">
          {hydrationProgress.running && verifyingQueue.loadingTasks.length > 0 && (
            <div className="appr-sync-strip" role="status" aria-live="polite">
              <div className="appr-sync-top">
                <span className="appr-sync-label">
                  <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
                  正在拉取待验收任务的最新交付详情（{hydrationProgress.checked}/{hydrationProgress.total}）…
                </span>
                <span>{syncPercent}%</span>
              </div>
              <Progress value={syncPercent} tone="warning" size="sm" />
            </div>
          )}

          {verifyingQueue.erroredTasks.map(({ task, message }) => (
            <ErrorState
              key={`verify-err-${task.taskId}`}
              compact
              title={`无法加载任务「${task.title}」的待验收成果`}
              message={message}
              onRetry={() => {
                void loadUserDeliverables(task.taskId, { force: true }).catch(() => undefined);
              }}
            />
          ))}

          {verifyingQueue.loadingTasks.map((task) => (
            <LoadingState
              key={`verify-loading-${task.taskId}`}
              compact
              label={`正在加载「${task.title}」的待验收成果与结果凭据…`}
            />
          ))}

          {overview === null && !coreForbidden ? (
            <LoadingState label="正在加载待验收成果…" rows={3} />
          ) : verifyingQueue.items.length === 0 &&
            verifyingQueue.loadingTasks.length === 0 &&
            verifyingQueue.erroredTasks.length === 0 ? (
            <EmptyState
              title="当前没有等待验收的阶段成果"
              description="当 AI 团队完成需要人工验收的阶段交付时，成果摘要与完整预览会第一时间出现在这里。"
              action={
                <Button
                  variant="secondary"
                  onClick={() => navigate({ space: 'workspace', page: 'deliverables' })}
                >
                  前往交付中心浏览历史成果
                </Button>
              }
            />
          ) : (
            <div className="appr-list">
              {verifyingQueue.items.map(({ task, step, planVersion }) => {
                const hasResultId =
                  typeof step.resultId === 'string' && step.resultId.trim().length > 0;
                const isTaskRevalidating = Boolean(revalidatingDeliverablesByTask[task.taskId]);
                const staleAlert = staleAlertByStepId[step.stepId];
                const stepError = verifyErrorByStepId[step.stepId];
                const isSubmittingThisStep = pendingVerdict?.stepId === step.stepId;
                const isAnotherSubmitting =
                  pendingVerdict !== null && pendingVerdict.stepId !== step.stepId;
                const notesValue = verifyNotesByStepId[step.stepId] ?? '';
                const hasRetryAvailable = step.canRetry && !step.retriesExhausted;
                const verdictButtonsDisabled =
                  !hasResultId ||
                  isTaskRevalidating ||
                  isGuardBlocked ||
                  isSubmittingThisStep ||
                  isAnotherSubmitting ||
                  staleAlert !== undefined;

                const summaryMarkdown =
                  typeof step.summary === 'string' && step.summary.trim().length > 0
                    ? step.summary.trim()
                    : typeof step.deliverableText === 'string' &&
                        step.deliverableText.trim().length > 0
                      ? buildCompactTextExcerpt(step.deliverableText, 420)
                      : null;

                const mediaCount = step.mediaDeliverables?.length ?? 0;
                const sourceCount = step.sources?.length ?? 0;

                return (
                  <article
                    key={`${task.taskId}::${step.stepId}`}
                    className={`appr-card appr-card--warning${staleAlert !== undefined ? ' appr-card--stale' : ''}`}
                    data-verify-step-id={step.stepId}
                  >
                    <header className="appr-card-header">
                      <div className="appr-card-heading">
                        <div className="appr-card-badges">
                          <Badge tone="warning" size="sm" dot>
                            等待验收
                          </Badge>
                          {isTaskRevalidating && (
                            <Badge tone="info" size="sm" dot>
                              正在刷新验收结果…
                            </Badge>
                          )}
                          {planVersion !== null && (
                            <Badge tone="neutral" size="sm">
                              方案 v{planVersion}
                            </Badge>
                          )}
                          {mediaCount > 0 && (
                            <Badge tone="info" size="sm">
                              含 {mediaCount} 个媒体附件
                            </Badge>
                          )}
                          {sourceCount > 0 && (
                            <Badge tone="neutral" size="sm">
                              引用 {sourceCount} 个来源
                            </Badge>
                          )}
                        </div>
                        <h3 className="appr-card-title">{step.title}</h3>
                        <div className="appr-card-origin">
                          <span>所属任务：</span>
                          <button
                            type="button"
                            className="appr-task-link"
                            onClick={() => openTaskDetail(task.taskId)}
                          >
                            {task.title}
                          </button>
                          {step.submittedAtIso !== null && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>提交于 {formatRelativeTime(step.submittedAtIso)}</span>
                            </>
                          )}
                          {step.actualCostUsdFormatted !== undefined &&
                            step.actualCostUsdFormatted !== null && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>本步成本 {formatFriendlyUsd(step.actualCostUsdFormatted)}</span>
                              </>
                            )}
                        </div>
                      </div>

                      <div className="appr-card-header-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            if (staleAlert !== undefined) {
                              acknowledgeStaleAlert(step.stepId);
                            }
                            setPreviewTarget({ taskId: task.taskId, stepId: step.stepId });
                          }}
                        >
                          {staleAlert !== undefined ? '预览最新成果' : '预览完整成果'}
                        </Button>
                      </div>
                    </header>

                    {/* Stale Result Alert (409 CONFLICT_CAS) */}
                    {staleAlert !== undefined && (
                      <div className="appr-banner appr-banner--warning" role="alert">
                        <div className="appr-banner-body">
                          <span className="appr-banner-title">交付成果已更新，需重新复核</span>
                          <span>{staleAlert.message}</span>
                        </div>
                        <div className="appr-banner-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              acknowledgeStaleAlert(step.stepId);
                              setPreviewTarget({ taskId: task.taskId, stepId: step.stepId });
                            }}
                          >
                            预览最新成果
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => acknowledgeStaleAlert(step.stepId)}
                          >
                            已核对最新内容
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Scoped Verification Error */}
                    {stepError !== undefined && (
                      <ErrorState
                        compact
                        title="提交验收未成功"
                        message={stepError}
                        onDismiss={() =>
                          setVerifyErrorByStepId((prev) => {
                            const next = { ...prev };
                            delete next[step.stepId];
                            return next;
                          })
                        }
                      />
                    )}

                    {/* Step Summary (MarkdownView) */}
                    {summaryMarkdown !== null ? (
                      <div className="appr-summary-box">
                        <MarkdownView content={summaryMarkdown} />
                      </div>
                    ) : (
                      <div className="appr-readonly-note">
                        {step.deliverableUnavailableReason !== null
                          ? formatUnavailableDeliverableMessage(step.deliverableUnavailableReason)
                          : '该阶段未提供文本摘要，请点击上方「预览完整成果」查看附件与详细信息。'}
                      </div>
                    )}

                    {/* Acceptance Checks if available */}
                    {step.acceptanceChecks !== undefined && step.acceptanceChecks.length > 0 && (
                      <div className="appr-checks-grid">
                        {step.acceptanceChecks.map((check, idx) => {
                          const badge = mapAcceptanceCheckBadge(check.status);
                          return (
                            <div key={`${step.stepId}-chk-${idx}`} className="appr-check-chip">
                              <div className="appr-check-top">
                                <span className="appr-check-title">{check.criterion}</span>
                                <Badge tone={badge.tone} size="sm">
                                  {badge.label}
                                </Badge>
                              </div>
                              {check.detail.trim().length > 0 && (
                                <span className="appr-check-detail">{check.detail}</span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Notes Textarea */}
                    <Textarea
                      label="验收说明 / 修改意见（选填）"
                      placeholder="例如：核心结论清晰，可以进入下一步；或列出希望 AI 补充/修正的具体要点…"
                      rows={2}
                      value={notesValue}
                      disabled={isSubmittingThisStep || isGuardBlocked}
                      onChange={(event) => {
                        const val = event.target.value;
                        setVerifyNotesByStepId((prev) => ({ ...prev, [step.stepId]: val }));
                      }}
                    />

                    {/* Verdict Actions strictly bound to expectedResultId */}
                    <footer className="appr-verdict-footer">
                      <span
                        className={`appr-verdict-hint${
                          isTaskRevalidating || !hasResultId || staleAlert !== undefined
                            ? ' appr-verdict-hint--warn'
                            : ''
                        }`}
                      >
                        {isTaskRevalidating
                          ? '正在刷新验收结果…待核验完成后即可提交决定。'
                          : !hasResultId
                            ? '正在等待服务端生成结果凭据（resultId），暂不可提交验收。'
                            : staleAlert !== undefined
                              ? '检测到版本更新，请先预览或确认最新成果后再提交决定。'
                              : !hasRetryAvailable
                                ? '该步骤自动重试额度已用尽，可选择验收通过或驳回。'
                                : '所有验收决定均严格绑定当前结果版本，防止误批过期内容。'}
                      </span>

                      <div className="appr-verdict-actions">
                        <Button
                          variant="success"
                          size="sm"
                          loading={isSubmittingThisStep && pendingVerdict?.verdict === 'PASS'}
                          disabled={verdictButtonsDisabled}
                          onClick={() => void executeVerifyStep(task.taskId, step, 'PASS')}
                        >
                          验收通过
                        </Button>

                        <Button
                          variant="secondary"
                          size="sm"
                          loading={isSubmittingThisStep && pendingVerdict?.verdict === 'RETRY'}
                          disabled={verdictButtonsDisabled || !hasRetryAvailable}
                          onClick={() => void executeVerifyStep(task.taskId, step, 'RETRY')}
                        >
                          要求修改重试
                        </Button>

                        <Button
                          variant="danger"
                          size="sm"
                          loading={isSubmittingThisStep && pendingVerdict?.verdict === 'FAIL'}
                          disabled={verdictButtonsDisabled}
                          onClick={() => {
                            if (step.resultId !== null && step.resultId.trim().length > 0) {
                              setRejectConfirm({
                                taskId: task.taskId,
                                stepId: step.stepId,
                                stepTitle: step.title,
                                taskTitle: task.title,
                                resultId: step.resultId,
                              });
                            }
                          }}
                        >
                          驳回
                        </Button>
                      </div>
                    </footer>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* ── TAB 3: 待澄清问题 (clarifications) ── */}
      {activeTab === 'clarifications' && (
        <section className="appr-panel" role="tabpanel" aria-label="待澄清问题">
          {/* Honest bounded hydration progress banner scoped strictly to all non-terminal candidates */}
          {clarificationQueue.running && (
            <div className="appr-sync-strip" role="status" aria-live="polite">
              <div className="appr-sync-top">
                <span className="appr-sync-label">
                  <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
                  正在同步各任务待澄清项 ({clarificationQueue.checkedCandidateCount}/
                  {clarificationQueue.totalCandidateCount})...
                </span>
                <span>{clarificationSyncPercent}%</span>
              </div>
              <Progress value={clarificationSyncPercent} tone="info" size="sm" />
            </div>
          )}

          {clarificationQueue.erroredCandidateCount > 0 && (
            <div className="appr-banner appr-banner--warning" role="status">
              <span>
                有 {clarificationQueue.erroredCandidateCount} 个非终态任务的澄清状态暂时未能同步（可能无权限或网络波动）。
              </span>
              <Button variant="secondary" size="sm" onClick={handleRefreshAll}>
                重试同步
              </Button>
            </div>
          )}

          {overview === null && !coreForbidden ? (
            <LoadingState label="正在检查各任务待澄清问题…" rows={3} />
          ) : clarificationQueue.items.length === 0 && !clarificationQueue.running ? (
            <EmptyState
              title="当前没有需要您补充澄清的问题"
              description="当 AI 团队在执行任务过程中遇到业务决策分歧或缺少必要背景资料时，会主动发起澄清提问并展示在这里。"
            />
          ) : clarificationQueue.items.length === 0 ? (
            <LoadingState label="正在检查各非终态任务的待澄清问题…" rows={3} />
          ) : (
            <div className="appr-list">
              {clarificationQueue.items.map(({ task, clarification }) => {
                const isHumanSession = session?.kind === 'human';
                const draftText = clarDraftById[clarification.clarificationId] ?? '';
                const isBusy = answeringId === clarification.clarificationId;
                const clarError = clarErrorById[clarification.clarificationId];

                return (
                  <article
                    key={clarification.clarificationId}
                    className="appr-card appr-card--info"
                    data-clarification-id={clarification.clarificationId}
                  >
                    <header className="appr-card-header">
                      <div className="appr-card-heading">
                        <div className="appr-card-badges">
                          <Badge tone="info" size="sm" dot>
                            待补充澄清
                          </Badge>
                          <Badge tone="neutral" size="sm">
                            方案 v{clarification.planVersion}
                          </Badge>
                        </div>
                        <h3 className="appr-card-title">{clarification.stepTitle}</h3>
                        <div className="appr-card-origin">
                          <span>所属任务：</span>
                          <button
                            type="button"
                            className="appr-task-link"
                            onClick={() => openTaskDetail(task.taskId)}
                          >
                            {task.title}
                          </button>
                          <span aria-hidden="true">·</span>
                          <span>提出于 {formatRelativeTime(clarification.createdAtIso)}</span>
                        </div>
                      </div>

                      <div className="appr-card-header-right">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openTaskDetail(task.taskId)}
                        >
                          查看任务详情
                        </Button>
                      </div>
                    </header>

                    <div className="appr-question-box">
                      <p className="appr-question-text">{clarification.question}</p>
                      {clarification.rationale.trim().length > 0 && (
                        <p className="appr-rationale-text">
                          <strong>原因说明：</strong>
                          {clarification.rationale}
                        </p>
                      )}
                      {clarification.resumeHint.trim().length > 0 && (
                        <p className="appr-rationale-text">
                          <strong>回复后将继续：</strong>
                          {clarification.resumeHint}
                        </p>
                      )}
                      {clarification.requiredMaterials.length > 0 && (
                        <div className="appr-materials-row">
                          <span>建议补充材料：</span>
                          {clarification.requiredMaterials.map((mat, idx) => (
                            <Badge key={`${clarification.clarificationId}-mat-${idx}`} tone="neutral" size="sm">
                              {mat}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Quick Option Chips */}
                    {clarification.options.length > 0 && (
                      <div className="appr-options-group">
                        <span className="appr-options-label">
                          {isHumanSession ? '快捷选项（点击可填入回复框）：' : '可选建议方向：'}
                        </span>
                        <div className="appr-options-chips">
                          {clarification.options.map((opt, idx) => {
                            const isSelected = draftText.trim() === opt.trim();
                            return isHumanSession ? (
                              <button
                                key={`${clarification.clarificationId}-opt-${idx}`}
                                type="button"
                                className={`appr-option-chip${
                                  isSelected ? ' appr-option-chip--selected' : ''
                                }`}
                                disabled={isBusy || isGuardBlocked}
                                onClick={() => handleSelectClarOption(clarification, opt)}
                              >
                                {opt}
                              </button>
                            ) : (
                              <span
                                key={`${clarification.clarificationId}-opt-${idx}`}
                                className="appr-option-chip appr-option-chip--readonly"
                              >
                                {opt}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Scoped inline error (403/404 preserves session!) */}
                    {clarError !== undefined && (
                      <ErrorState
                        compact
                        title="无法提交澄清回答"
                        message={clarError}
                        onDismiss={() =>
                          setClarErrorById((prev) => {
                            const next = { ...prev };
                            delete next[clarification.clarificationId];
                            return next;
                          })
                        }
                      />
                    )}

                    {/* Human reply form vs non-human read-only view (INV-1) */}
                    {isHumanSession ? (
                      <div className="appr-reply-form">
                        <Textarea
                          label="您的回复"
                          placeholder="请输入明确的业务要求或补充信息，提交后 AI 团队将自动恢复推进…"
                          rows={3}
                          value={draftText}
                          disabled={isBusy || isGuardBlocked}
                          onChange={(event) => {
                            const val = event.target.value;
                            setClarDraftById((prev) => ({
                              ...prev,
                              [clarification.clarificationId]: val,
                            }));
                          }}
                        />
                        <div className="appr-reply-actions">
                          <span className="appr-verdict-hint">
                            提交权限由服务端按任务归属与委派规则实时校验。
                          </span>
                          <Button
                            variant="primary"
                            size="sm"
                            loading={isBusy}
                            disabled={
                              draftText.trim().length === 0 ||
                              isGuardBlocked ||
                              answeringId !== null
                            }
                            onClick={() => void handleSubmitClarification(clarification)}
                          >
                            提交回答
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="appr-readonly-note" role="note">
                        当前登录身份为非人工凭证，仅支持只读查看待澄清问题；如需提交回复并继续任务，请由具备权限的人工账号登录操作。
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* ── TAB 4: 已处理归档 (history, UX-011) ── */}
      {activeTab === 'history' && (() => {
        const effectiveHistoryCategory = historyLoadedFilter ?? historyFilter;
        const activeCategoryTotal = getHistoryCategoryCount(historyCounts, effectiveHistoryCategory);
        const hasMoreHistory =
          activeCategoryTotal !== null && activeCategoryTotal > historyItems.length;
        const canLoadMoreHistory = hasMoreHistory && historyLoadedLimit < HISTORY_MAX_LIMIT;
        const reachedHistoryApiCap =
          hasMoreHistory && historyLoadedLimit >= HISTORY_MAX_LIMIT && !historyLoading;

        return (
        <section className="appr-panel" role="tabpanel" aria-label="已处理归档">
          <div className="appr-history-toolbar">
            <div className="appr-history-filters" role="group" aria-label="已处理归档分类筛选">
              {HISTORY_FILTER_OPTIONS.map((option) => {
                const isSelected = historyFilter === option.id;
                const count = getHistoryCategoryCount(historyCounts, option.id);
                return (
                  <button
                    key={option.id}
                    type="button"
                    className={`appr-history-filter-pill${
                      isSelected ? ' appr-history-filter-pill--active' : ''
                    }`}
                    aria-pressed={isSelected}
                    onClick={() => {
                      if (historyFilter !== option.id) {
                        setHistoryFilter(option.id);
                        setHistoryLimit(HISTORY_INITIAL_LIMIT);
                      }
                    }}
                  >
                    <span>{option.label}</span>
                    {count !== null && <span className="appr-history-filter-count">{count}</span>}
                  </button>
                );
              })}
            </div>
            {historyLoading && historyLoadedFilter === historyFilter && (
              <span className="appr-history-refreshing" role="status" aria-live="polite">
                <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
                正在同步最新归档…
              </span>
            )}
          </div>

          {historyLoading && historyLoadedFilter !== historyFilter ? (
            <LoadingState label="正在加载已处理审批归档…" rows={3} />
          ) : historyError !== null ? (
            <ErrorState
              title="无法加载已处理审批归档"
              message={historyError}
              onRetry={() => void loadApprovalHistory(historyFilter, undefined, historyLimit)}
            />
          ) : historyItems.length === 0 ? (
            <EmptyState
              title={
                historyFilter === 'all' ? '暂无已处理的审批归档记录' : '当前分类下暂无历史审批记录'
              }
              description={
                historyFilter === 'all'
                  ? '当您完成外部动作授权、阶段成果验收或回复 AI 待澄清问题后，所有真实处理记录会自动沉淀在这里供随时回溯。'
                  : '切换回「全部」可查看其他类型的已处理审批记录。'
              }
              action={
                historyFilter !== 'all' ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setHistoryFilter('all');
                      setHistoryLimit(HISTORY_INITIAL_LIMIT);
                    }}
                  >
                    查看全部归档
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="appr-history-toolbar" role="status" aria-live="polite">
                <span className="appr-history-refreshing">
                  {activeCategoryTotal !== null
                    ? `已展示最近 ${historyItems.length} 条归档（本分类共 ${activeCategoryTotal} 条）`
                    : `已展示最近 ${historyItems.length} 条归档`}
                </span>
                {canLoadMoreHistory && (
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={historyLoading}
                    disabled={historyLoading}
                    onClick={() => setHistoryLimit(HISTORY_MAX_LIMIT)}
                  >
                    加载更多（最多 {HISTORY_MAX_LIMIT} 条）
                  </Button>
                )}
                {reachedHistoryApiCap && (
                  <span className="appr-history-refreshing">
                    当前归档列表最多展示最近 {HISTORY_MAX_LIMIT} 条已处理记录（按处理时间倒序）。
                  </span>
                )}
              </div>
              <div className="appr-list">
              {historyItems.map((item) => {
                const categoryBadge = mapHistoryCategoryBadge(item.category);
                const outcomeDisplay = mapHistoryOutcomeDisplay(item.decisionOutcome);
                const secondaryLifecyclePill = mapHistorySecondaryLifecyclePill(item);
                const displayTitle =
                  sanitizeHistoryTextForUser(item.title) ??
                  sanitizeHistoryTextForUser(item.stepTitle) ??
                  sanitizeHistoryTextForUser(item.taskTitle) ??
                  '历史审批记录';
                const displayTaskTitle =
                  sanitizeHistoryTextForUser(item.taskTitle) ?? '查看关联任务';
                const displayStepTitle = sanitizeHistoryTextForUser(item.stepTitle);
                const displaySummary = sanitizeHistoryTextForUser(item.summary);
                const displayNotes = sanitizeHistoryTextForUser(item.notes);
                const displayTargetRef = sanitizeHistoryTextForUser(item.targetRef);
                const friendlyCost =
                  item.estimatedCostMicroUsd !== undefined &&
                  item.estimatedCostMicroUsd !== null &&
                  item.estimatedCostMicroUsd.trim().length > 0
                    ? formatFriendlyUsd(item.estimatedCostMicroUsd)
                    : null;
                const actorTimeText = formatHistoryActorAndTime(item);
                const priorApprovalNote = formatHistoryPriorApprovalNote(item);

                return (
                  <article
                    key={item.id}
                    className={`appr-card appr-card--${outcomeDisplay.cardAccent}`}
                    data-history-id={item.id}
                    data-history-category={item.category}
                    data-history-task-id={item.taskId}
                  >
                    <header className="appr-card-header">
                      <div className="appr-card-heading">
                        <div className="appr-card-badges">
                          <Badge tone={categoryBadge.tone} size="sm">
                            {categoryBadge.label}
                          </Badge>
                          <Badge tone={outcomeDisplay.tone} size="sm" dot>
                            {outcomeDisplay.label}
                          </Badge>
                          {secondaryLifecyclePill !== null && (
                            <Badge tone="neutral" size="sm">
                              {secondaryLifecyclePill}
                            </Badge>
                          )}
                        </div>
                        <h3 className="appr-card-title">{displayTitle}</h3>
                        <div className="appr-card-origin">
                          <span>所属任务：</span>
                          <button
                            type="button"
                            className="appr-task-link"
                            onClick={() => openTaskDetail(item.taskId)}
                          >
                            {displayTaskTitle}
                          </button>
                          {displayStepTitle !== null && displayStepTitle !== displayTitle && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>阶段：{displayStepTitle}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="appr-card-header-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => openTaskDetail(item.taskId)}
                        >
                          查看所属任务
                        </Button>
                      </div>
                    </header>

                    {displaySummary !== null && displaySummary !== displayTitle && (
                      <p className="appr-history-summary">{displaySummary}</p>
                    )}

                    {(displayTargetRef !== null || friendlyCost !== null) && (
                      <div className="appr-history-meta-row">
                        {displayTargetRef !== null && (
                          <span className="appr-history-meta-chip">
                            <strong>作用对象：</strong>
                            <span>{displayTargetRef}</span>
                          </span>
                        )}
                        {friendlyCost !== null && (
                          <span className="appr-history-meta-chip">
                            <strong>预估费用：</strong>
                            <span>{friendlyCost}</span>
                          </span>
                        )}
                      </div>
                    )}

                    {displayNotes !== null && (
                      <div className="appr-history-notes">
                        <span className="appr-history-notes-label">
                          {mapHistoryNotesLabel(item.category)}：
                        </span>
                        <span className="appr-history-notes-text">{displayNotes}</span>
                      </div>
                    )}

                    <footer className="appr-history-footer">
                      <span className="appr-history-actor">{actorTimeText}</span>
                      {priorApprovalNote !== null && (
                        <span className="appr-history-prior-note">{priorApprovalNote}</span>
                      )}
                    </footer>
                  </article>
                );
              })}
              </div>
            </>
          )}
        </section>
        );
      })()}

      {/* Explanatory Audit Trail Footer */}
      <footer className="appr-footer-note">
        <p className="appr-footer-text">
          已处理的审批会即时从待办队列移除并自动归档至「已处理归档」标签页（最多展示最近 {HISTORY_MAX_LIMIT} 条）；如需查看近期系统授权事件，可前往 AI 运维空间的「执行与运行态」。
        </p>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => navigate({ space: 'ops', category: 'execution' })}
        >
          查看近期授权事件
        </Button>
      </footer>

      {/* Reject Confirmation Dialog bound strictly to step.resultId */}
      <ConfirmDialog
        open={rejectConfirm !== null}
        onClose={() => setRejectConfirm(null)}
        onConfirm={() => {
          if (rejectConfirm === null) {
            return;
          }
          const match = verifyingQueue.items.find(
            (item) =>
              item.task.taskId === rejectConfirm.taskId &&
              item.step.stepId === rejectConfirm.stepId,
          );
          if (match !== undefined && match.step.resultId === rejectConfirm.resultId) {
            void executeVerifyStep(match.task.taskId, match.step, 'FAIL');
          } else {
            setRejectConfirm(null);
          }
        }}
        title="确认驳回该阶段成果？"
        description={
          rejectConfirm !== null
            ? `确认将「${rejectConfirm.taskTitle} / ${rejectConfirm.stepTitle}」标记为验收未通过（驳回）吗？提交后该步骤将进入失败状态。`
            : ''
        }
        confirmLabel="确认驳回"
        cancelLabel="再检查一下"
        tone="danger"
        busy={pendingVerdict !== null}
      />

      {/* Full Deliverable Preview Drawer for Verifying Steps */}
      <Drawer
        open={activePreviewStep !== null}
        onClose={() => setPreviewTarget(null)}
        title={activePreviewStep?.step.title ?? '待验收成果预览'}
        subtitle={
          activePreviewStep !== null
            ? `${activePreviewStep.task.title}${
                activePreviewStep.planVersion !== null ? ` · 方案 v${activePreviewStep.planVersion}` : ''
              }`
            : undefined
        }
        side="right"
        width="lg"
        footer={
          activePreviewStep !== null ? (
            <div className="appr-drawer-footer">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => openTaskDetail(activePreviewStep.task.taskId)}
              >
                前往所属任务
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setPreviewTarget(null)}>
                关闭预览
              </Button>
            </div>
          ) : null
        }
      >
        {activePreviewStep !== null && (
          <div className="appr-drawer-stack">
            {activePreviewTextInfo !== null ? (
              <FilePreview
                kind={activePreviewTextInfo.kind}
                title={activePreviewStep.step.title}
                textContent={activePreviewTextInfo.previewText}
                language={activePreviewTextInfo.language}
                onDownload={() =>
                  triggerTextBlobDownload(
                    activePreviewStep.step.title,
                    activePreviewTextInfo.previewText,
                    activePreviewTextInfo.kind,
                    activePreviewTextInfo.language,
                  )
                }
              />
            ) : (
              <div className="appr-readonly-note">
                {activePreviewStep.step.deliverableUnavailableReason !== null
                  ? formatUnavailableDeliverableMessage(
                      activePreviewStep.step.deliverableUnavailableReason,
                    )
                  : '该步骤未产出正文文本交付。'}
              </div>
            )}

            {activePreviewStep.step.deliverableTruncated && (
              <div className="appr-banner appr-banner--info" role="status">
                <span>正文预览已按长度窗口截断展示，可点击上方下载或前往任务详情查看完整记录。</span>
              </div>
            )}

            {activePreviewStep.step.mediaDeliverables !== undefined &&
              activePreviewStep.step.mediaDeliverables.length > 0 && (
                <div className="appr-drawer-stack">
                  {activePreviewStep.step.mediaDeliverables.map((att) => (
                    <MediaTicketPreview key={att.attachmentId} attachment={att} />
                  ))}
                </div>
              )}

            {activePreviewStep.step.limitations !== undefined &&
              activePreviewStep.step.limitations.length > 0 && (
                <section className="appr-drawer-section">
                  <h4 className="appr-drawer-section-title">已知局限与注意事项</h4>
                  <ul className="appr-drawer-sources">
                    {activePreviewStep.step.limitations.map((lim, idx) => (
                      <li key={`prev-lim-${idx}`} className="appr-drawer-source-item">
                        {lim}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

            {activePreviewStep.step.sources !== undefined &&
              activePreviewStep.step.sources.length > 0 && (
                <section className="appr-drawer-section">
                  <h4 className="appr-drawer-section-title">
                    引用来源（{activePreviewStep.step.sources.length}）
                  </h4>
                  <ul className="appr-drawer-sources">
                    {activePreviewStep.step.sources.map((src, idx) => {
                      const safeHref = getSafeExternalHttpUrl(src.sourceRef);
                      return (
                        <li key={`${src.id}-${idx}`} className="appr-drawer-source-item">
                          <div className="appr-drawer-source-title">
                            <Badge tone="info" size="sm">
                              {mapSourceKindLabel(src.kind)}
                            </Badge>
                            <span>{src.title}</span>
                            {src.timestampIso !== undefined && src.timestampIso !== null && (
                              <span>· {formatDateTimeFull(src.timestampIso)}</span>
                            )}
                          </div>
                          {src.excerptSummary !== undefined &&
                            src.excerptSummary !== null &&
                            src.excerptSummary.trim().length > 0 && (
                              <span>{src.excerptSummary.trim()}</span>
                            )}
                          {safeHref !== null && (
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="appr-drawer-source-link"
                            >
                              {safeHref}
                            </a>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
          </div>
        )}
      </Drawer>
    </div>
  );
}

export default ApprovalsPage;
